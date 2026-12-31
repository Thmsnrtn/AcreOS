import { pgTable, text, serial, integer, bigint, bigserial, boolean, timestamp, numeric, varchar, jsonb, index, uniqueIndex, date, real, doublePrecision, check, customType, primaryKey, uuid } from "drizzle-orm/pg-core";
import { relations, sql } from "drizzle-orm";
import { createInsertSchema } from "./db/createInsertSchema";
import { z } from "zod";

// W5-1 schema-split: tables now living in shared/schema/*.ts but referenced
// by relations blocks above their re-export line need direct import here.
// The re-exports at the bottom of this file are still the public API; these
// imports just resolve the forward-reference for the relations() calls.
import { chartOfAccounts, accountLedgerEntries } from "./schema/accounting-ops";
import { users } from "./models/auth";
import { dealRooms } from "./schema/marketplace";

// DEFECT-0048 batch 3: tables moved to shared/schema/*.ts that the monolith
// still names lazily (inside references(() => …) / index callbacks / types).
import { activityLog } from "./schema/ops-workflow";
// Pax controls (customer autonomy clarity program, 2026-09-02) — the typed
// shapes behind organizations.pax_controls and pending_actions.origin /
// source_ref. Type-only, so nothing here reaches the client bundle.
import type { PaxAskOrigin, PaxAskSourceRef, PaxControls } from "./pax-controls";
import type { MaxBidRecord, DiscardRecord } from "./tax/maxBid";
import type { AuctionCalendarRecord, RegistrationRecord } from "./tax/auctionCalendar";
import { CREDIT_PACK_CATALOG } from "./billing/credit-packs";
import { TIER_LIMITS } from "./billing/tier-limits";
import { TIER_PRICES_CENTS, type Tier } from "./billing/tier-pricing";

/**
 * Phase 3 Week 14 (Sayuri-Vatanen §1): pgvector custom column type.
 *
 * Drizzle's pg-core doesn't ship a native `vector` type, so we declare a
 * `customType` that serializes a number[] to pgvector's wire format
 * (`[0.1,0.2,…]`) and deserializes it back. The dimension is encoded in
 * the SQL type only — we accept any-length arrays in JS and let Postgres
 * enforce the dim at write time.
 *
 * Used by `deal_patterns.embedding_vector` (dim=1536, OpenAI
 * `text-embedding-3-small`).
 */
export const vectorColumn = customType<{
  data: number[];
  driverData: string;
  config: { dimensions: number };
}>({
  dataType(config) {
    return `vector(${config?.dimensions ?? 1536})`;
  },
  toDriver(value: number[]): string {
    return `[${value.join(",")}]`;
  },
  fromDriver(value: string | number[]): number[] {
    if (Array.isArray(value)) return value as number[];
    if (typeof value === "string") {
      // Wire format: "[0.1,0.2,...]"
      const trimmed = value.replace(/^\[|\]$/g, "");
      if (!trimmed) return [];
      return trimmed.split(",").map((n) => parseFloat(n));
    }
    return [];
  },
});

// Import Auth and Chat models
export * from "./models/auth";
export * from "./models/chat";

// ============================================
// ORGANIZATIONS & TEAM MANAGEMENT
// ============================================

// Organizations (tenants for multi-tenancy)
export const organizations = pgTable("organizations", {
  id: serial("id").primaryKey(),
  name: text("name").notNull(),
  slug: text("slug").notNull().unique(),
  ownerId: text("owner_id").notNull(), // Replit user ID
  subscriptionTier: text("subscription_tier").notNull().default("free"), // free, starter, pro, scale (aliased to solo/operator/empire in shared/billing/tier-pricing.ts)
  subscriptionStatus: text("subscription_status").notNull().default("active"),
  // Billing cadence for the active subscription. MRR math
  // (monthlyRevenueCentsFor in shared/billing/tier-pricing.ts) normalises
  // yearly subscriptions to a per-month figure.
  billingInterval: text("billing_interval").notNull().default("monthly"), // monthly | yearly
  // Credit-pool grandfathering (founder decision 2026-10-08): Scale's included
  // pool moved 8,000 → 3,000 for NEW customers; an org already on Scale keeps
  // its previous pool until its next renewal. NULL pool = not grandfathered.
  // NULL ends_at = "until the next renewal, date not yet known" — the Stripe
  // webhook stamps the current period end, and a renewal ends it. Resolved
  // ONLY through creditPool.creditPoolFor().
  creditPoolGrandfather: integer("credit_pool_grandfather"),
  creditPoolGrandfatherEndsAt: timestamp("credit_pool_grandfather_ends_at", { withTimezone: true }),
  stripeCustomerId: text("stripe_customer_id"),
  stripeSubscriptionId: text("stripe_subscription_id"),
  creditBalance: numeric("credit_balance").default("0"), // prepaid credit balance in cents
  // Dunning state
  dunningStage: text("dunning_stage").default("none"), // none, grace_period, warning, restricted, suspended, cancelled
  dunningStartedAt: timestamp("dunning_started_at"),
  lastPaymentFailedAt: timestamp("last_payment_failed_at"),
  // Auto top-up settings
  autoTopUpEnabled: boolean("auto_top_up_enabled").default(false),
  autoTopUpThresholdCents: integer("auto_top_up_threshold_cents").default(200), // Trigger when below $2
  autoTopUpAmountCents: integer("auto_top_up_amount_cents").default(2500), // Add $25
  // Seat management
  additionalSeats: integer("additional_seats").default(0), // Extra seats purchased beyond tier limit
  // Per-seat pricing (Phase 5 §5 — team-readiness). seat_count is the total
  // seats the org has set. It is read ONLY through shared/billing/seats.ts:
  // the allowance never falls below the plan's included seats (TIER_LIMITS
  // includedSeats), and only seats beyond those are billed as add-ons — so
  // the default 1 means "what the plan includes". additional_seats is a
  // legacy column, honoured on top of the included seats; nothing writes it.
  seatCount: integer("seat_count").notNull().default(1),
  // Offer-approval threshold (Phase 5 §5 Part E). When non-null, offers
  // with cashOffer or termsOffer above this dollar amount route to the
  // /team/offer-approvals queue instead of going out the door.
  requiresApprovalOffersOver: numeric("requires_approval_offers_over"),
  // Founder status - bypasses all limits and credit checks
  isFounder: boolean("is_founder").default(false),
  // Note Investor vertical (Phase 5 §5 Q4 2026). The wizard's first question
  // captures whether this org buys land, buys notes, or both. Drives sidebar
  // module visibility, onboarding-flow step skipping, and the persona
  // vocabulary register applied across the surface. Defaults to 'land' to
  // preserve every legacy org's behavior — they continue to see the land
  // surface unchanged.
  investorType: text("investor_type").notNull().default("land"), // 'land' | 'notes' | 'both'
  // Onboarding wizard state
  onboardingCompleted: boolean("onboarding_completed").default(false),
  onboardingStep: integer("onboarding_step").default(0),
  onboardingData: jsonb("onboarding_data").$type<{
    businessType?: "land_flipper" | "note_investor" | "hybrid" | "residential_wholesaler" | "fix_and_flip" | "buy_and_hold" | "commercial" | "short_term_rental" | "creative_finance" | "developer" | "subdivider" | "tax_lien_deed" | "multifamily" | "mobile_home" | "agent_investor";
    dataImported?: boolean;
    stripeConnected?: boolean;
    campaignCreated?: boolean;
    completedSteps?: number[];
    skippedSteps?: number[];
    aiTips?: string[];
    // Tax-identity onboarding step (1099 issuer fields). Stored here rather
    // than as a top-level column because the columns shipped via 0035; the
    // skip flag is purely UX state. The 1099 generator still 422s when the
    // identity columns are unset — skipping only completes onboarding.
    skippedTaxIdentity?: { skipped: boolean; skippedAt: string };
    taxIdentityCapturedAt?: string;
  }>(),
  settings: jsonb("settings").$type<{
    // Opt-in to cross-customer data (founder ruling 2026-09-29 #11): only
    // orgs with this true contribute to any figure shown to another org.
    // Read and written ONLY through server/services/sophiePrivacyGuard.ts.
    crossOrgLearningConsent?: boolean;
    // W5a giving: the county the member says they are in. The founder's
    // $1/paying member/month goes to the food bank mapped to it. Absent =
    // counted as "no county on file", never guessed.
    givingArea?: { state: string; county: string };
    timezone?: string;
    currency?: string;
    defaultInterestRate?: number;
    defaultTermMonths?: number;
    companyAddress?: string;
    companyPhone?: string;
    companyEmail?: string;
    onboardingCompleted?: boolean;
    showTips?: boolean;
    checklistDismissed?: boolean;
    notificationsConfigured?: boolean;
    mailMode?: "test" | "live";
    // Data Retention Policies (20.3)
    retentionPolicies?: {
      leads?: { enabled: boolean; retentionDays: number };
      closedDeals?: { enabled: boolean; retentionDays: number };
      auditLogs?: { enabled: boolean; retentionDays: number };
      communications?: { enabled: boolean; retentionDays: number };
      /** Tenant screening records; shared/privacy/tenantScreeningRetention.ts reads retentionDays (default 730). */
      tenantScreenings?: { enabled: boolean; retentionDays: number };
    };
    // AI Settings
    aiSettings?: {
      responseStyle?: "concise" | "detailed" | "balanced";
      defaultAgent?: string;
      autoSuggestions?: boolean;
      rememberContext?: boolean;
      // Pax inbox drafted-reply gate (product-call #10). Defaulted on; set
      // to false from Settings → Notifications when an org wants their
      // inbox replies fully manual.
      paxDraftEnabled?: boolean;
    };
    // Dashboard Widget Settings
    dashboardWidgets?: {
      order: string[];
      visibility: Record<string, boolean>;
    };
    /**
     * VA workflow definitions, authored by the customer.
     *
     * Stored here rather than in a table of their own, which is the shape that
     * makes the cap below load-bearing: `organizations` is SELECTed in full on
     * EVERY org-scoped request (getOrCreateOrg → getOrganizationByOwner), so
     * this array rides along on every read the product does. It had no cap and
     * no delete path — only create and list — so it grew forever.
     *
     * Declared here rather than reached through `(org as any).settings`, for
     * the same reason as `simulationMode` below: a field outside its column's
     * own type cannot be carried by a typed write and can be erased by one.
     */
    va_workflows?: Array<{
      id: string;
      organizationId: number;
      createdByUserId?: string | null;
      name: string;
      description?: string;
      triggerType?: string;
      triggerConfig?: Record<string, unknown>;
      steps: Array<{
        stepNumber: number;
        title?: string;
        category?: string;
        description?: string;
        assignToRole?: string;
        estimatedMinutes?: number;
        dependsOnStep?: number | null;
      }>;
      status?: string;
      createdAt?: string;
      updatedAt?: string;
    }>;
    /**
     * VA task escalations — a LOG, not a delivery mechanism.
     *
     * `POST /api/va/escalate` wrote here and did nothing else: no route, job or
     * screen anywhere in the repo ever read the key back, and the named
     * supervisor was never told. It returned `{ success: true }` regardless.
     * The escalation now goes out as a notification to the named supervisor —
     * that is the delivery — and this array is the record of it.
     *
     * Bounded, because `organizations` is SELECTed in full on every org-scoped
     * request. Trimming the oldest is safe ONLY because the signal itself lives
     * in `notifications`; before that, dropping an entry would have dropped the
     * escalation.
     */
    va_escalations?: Array<{
      id: string;
      taskId: string;
      reason: string;
      urgency?: string;
      escalatedByUserId?: string | null;
      supervisorUserId: string;
      escalatedAt: string;
      status?: string;
      /** When the supervisor's notification was created. Null = not delivered. */
      notifiedAt?: string | null;
    }>;
    // Per-org simulation kill-switch — layer 3 of server/utils/simulationMode.ts
    // ("the single source of truth for no real-world side effects"). Read by
    // isOrgSimulated(); when true, no mail, SMS, email or webhook leaves the
    // building for this org.
    //
    // It was NOT declared here while being read as `(org as any).settings
    // .simulationMode`, which meant the safety flag was outside the contract
    // its own column publishes: any typed write of `settings` composed from
    // this type could not carry it, and a write that REPLACED rather than
    // merged would have silently disarmed it with nothing to report. Every
    // writer merges today — `tests/unit/orgSettingsMerge.test.ts` derives that
    // from source and keeps it true.
    simulationMode?: boolean;
  }>(),
  // Free trial tracking
  trialStartedAt: timestamp("trial_started_at"), // When trial began
  trialEndsAt: timestamp("trial_ends_at"), // When trial expires (7 days from start)
  trialUsed: boolean("trial_used").default(false), // True once trial has been used (prevents repeat trials)
  // Trial tokens are retired (founder decision 2026-12-30): no screen could spend
  // one. Nothing reads or writes these two columns; they stay until a drop is approved.
  trialTokens: integer("trial_tokens").default(5),
  trialTokensGrantedAt: timestamp("trial_tokens_granted_at").defaultNow(),
  // Pax proactive notification settings
  proactiveNotificationLevel: varchar("proactive_notification_level", { length: 50 }).default("balanced"), // minimal, balanced, proactive, off
  // Pax autonomy level — controls how much Pax can act without per-action approval
  paxAutonomyLevel: varchar("pax_autonomy_level", { length: 20 }).default("assisted"), // assisted, supervised, autonomous
  // Pax controls (customer autonomy clarity program, 2026-09-02; spec §4.1;
  // migration 0250). Org-level and customer-writable: which of the two
  // OFFERED_STANCES, plus the three "runs on its own" switches. NULL means
  // "never set" and reads as PAX_CONTROLS_DEFAULTS — which EQUAL today's live
  // behaviour, so the deploy that adds the column changes nothing silently.
  // Read only through server/services/paxControls.ts, which parses it
  // strictly and fails CLOSED (stricter stance, switches off) on anything it
  // does not recognise. `pax_autonomy_level` above has no customer writer and
  // is dropped by a later migration once its zero-reader ratchet is green.
  paxControls: jsonb("pax_controls").$type<PaxControls>(),
  // UTM attribution for customer acquisition tracking
  utmSource: text("utm_source"),     // e.g. 'meta', 'google', 'organic'
  utmMedium: text("utm_medium"),     // e.g. 'cpc', 'social', 'email'
  utmCampaign: text("utm_campaign"), // e.g. 'land-investors-q1'
  utmContent: text("utm_content"),   // e.g. 'carousel-ad-1'
  // Timezone for scheduling and date display (IANA timezone name)
  timezone: text("timezone").default("America/New_York"),
  // Referral program credit balance (in cents)
  referralCredits: integer("referral_credits").notNull().default(0),
  // Churn risk scoring (0-100, 100 = highest risk)
  churnRiskScore: integer("churn_risk_score").notNull().default(0),
  churnRiskUpdatedAt: timestamp("churn_risk_updated_at"),
  churnRescueSentAt: timestamp("churn_rescue_sent_at"),
  // Real last-activity timestamp (stamped by the getOrCreateOrg heartbeat,
  // throttled ~15 min). Powers churn/health signals; null = no activity yet.
  lastActiveAt: timestamp("last_active_at"),
  // Milestone tracking for self-promotion nudges
  milestonesReached: jsonb("milestones_reached").$type<string[]>().default([]),
  referralNudgeSentAt: timestamp("referral_nudge_sent_at"),
  // ─── Tax / 1099 reporting identity ─────────────────────────────────────────
  // Captured during onboarding and required to issue valid 1099-INTs.
  // EIN is stored as ciphertext (AES-256-GCM) using the helpers in
  // server/services/configManager.ts (encryptValue / decryptValue).
  // All fields nullable because legacy orgs pre-date them; downstream tax
  // code MUST throw if missing rather than fall back to a placeholder.
  ein: text("ein"), // ciphertext of the payer EIN/SSN/ITIN
  taxIdType: text("tax_id_type"), // 'EIN' | 'SSN' | 'ITIN'
  taxAddress: jsonb("tax_address").$type<{
    line1?: string;
    line2?: string;
    city?: string;
    state?: string;
    zip?: string;
    country?: string;
    phone?: string;
  }>(),
  legalEntityName: text("legal_entity_name"), // exact IRS filing name
  // The org's OWN IRS Transmitter Control Code (Pub 1220, 5 chars). It is
  // printed in plaintext on every FIRE file the org transmits, so unlike
  // the EIN it is stored as captured, not encrypted. AcreOS never
  // substitutes a platform TCC: the FIRE builders refuse when this is
  // null (N-G8, bar-f note_investor).
  irsTcc: text("irs_tcc"),
  // Coriander §1: Recovery-console autopay freeze. When true, Stripe
  // collection is paused via collection_method = "send_invoice". Set by
  // founder during dispute / death / fraud workflows; cleared explicitly.
  autopayFrozen: boolean("autopay_frozen").notNull().default(false),
  autopayFrozenAt: timestamp("autopay_frozen_at", { withTimezone: true }),
  autopayFrozenReason: text("autopay_frozen_reason"),
  autopayFrozenUntil: timestamp("autopay_frozen_until", { withTimezone: true }),
  // ─── Tahoe E11: customer-elected pause (cancellation 4th rung) ──────
  // When `subscriptionPaused = true`, mutation routes 402 with a
  // "subscription paused" payload; reads continue to work. Stripe pauses
  // collection via subscription.pause_collection. Auto-resumes when
  // `subscriptionPauseEndsAt` passes (the resumeExpiredPauses job clears
  // the flag and Stripe also fires customer.subscription.resumed).
  // `subscriptionPausedAt` is the moment the user elected pause;
  // `subscriptionPauseReason` is a coarse category (matches the
  // cancellation-survey reasons so the founder surface can co-aggregate
  // pause vs cancel signal).
  subscriptionPaused: boolean("subscription_paused").notNull().default(false),
  subscriptionPausedAt: timestamp("subscription_paused_at"),
  subscriptionPauseEndsAt: timestamp("subscription_pause_ends_at"),
  subscriptionPauseReason: text("subscription_pause_reason"),
  // When the subscription last ENDED (founder ruling 2026-09-29 #3,
  // DEFECT-0106). Starts the 90-day borrower wind-down clock
  // (server/services/borrower/servicingPhase.ts). Stamped by every writer
  // that ends a subscription; a lender cancelled before this column existed
  // is stamped on first sight, so nobody's notice period is spent unseen.
  subscriptionEndedAt: timestamp("subscription_ended_at"),
  // ─── AI cost ceiling (Phase 3 Week 9) ───────────────────────────────────────
  // Per-org daily USD cap on AI spend. Enforced in routeAITask: if
  // sum(ai_usage_daily.totalUsd WHERE org=this AND date=today) >= this cap,
  // the call is rejected with 429 (AIQuotaExceeded). Default $50/day.
  // Set to 0 to disable enforcement (treats org as unlimited — used for
  // founder/internal orgs). Founder orgs already bypass via req.isFounder.
  orgAiQuotaDailyUsd: numeric("org_ai_quota_daily_usd", { precision: 10, scale: 2 }).notNull().default("50.00"),
  // ─── Pillar S — Founder daily attention budget ─────────────────────
  // Max number of action-required items the /founder/now inbox will
  // surface per day. Agents may write more to decisions_inbox_items;
  // overflow gets `deferred_until: tomorrow` rather than appearing.
  // 5 is a deliberate cap — see docs/archive/exhaustive-completion/pillar-s-
  // one-inbox.md for the rationale.
  founderDailyAttentionCap: integer("founder_daily_attention_cap").notNull().default(5),
  // ─── Underwriting defaults (Hank fix) ──────────────────────────────
  // Per-org owner-finance defaults used by blindOfferCalculator. The
  // hardcode was 9% APR / 84 months — Texas land standard is ~9.9%
  // APR / 120 months / 20% down / no balloon. Persisted as a single
  // jsonb so we can extend with cash-flip multipliers, hybrid splits,
  // etc. without another migration.
  underwritingDefaults: jsonb("underwriting_defaults").$type<{
    ownerFinance?: {
      apr: number; // annual percentage rate, e.g. 9.9
      termMonths: number; // amortization term, e.g. 120
      downPaymentPct: number; // 0-100, e.g. 20
      balloon: boolean; // true if a balloon payment is required at term end
    };
    // Fix-and-flip rules consumed by the MAO chain (/api/flip-analyzer/*,
    // server/services/flipUnderwriting.ts). The "cash-flip multipliers"
    // extension the column was designed for — no migration needed, this is
    // the same jsonb. Every field is optional: an absent field falls back to
    // PLATFORM_FLIP_DEFAULTS and is BADGED as a platform default in the UI,
    // never presented as the operator's own rule.
    flip?: {
      maoRulePct?: number; // percent of ARV the rule allows, e.g. 70
      rehabContingencyPct?: number; // added on top of the rehab estimate, e.g. 10
      sellingCostPct?: number; // resale cost as a percent of ARV, e.g. 7
      purchaseClosingPct?: number; // acquisition closing as a percent of price, e.g. 2
      holdMonths?: number; // months held from close to resale
      monthlyHoldingCostCents?: number; // carry per month, integer cents
      targetProfitPct?: number; // minimum acceptable net profit, percent of ARV
    };
    // Land buy/hold/resell rules, consumed by the blind-offer exit model
    // (server/services/landDealDefaults.ts). Same jsonb, no migration — and
    // the same optional-with-provenance discipline as `flip` above: an absent
    // field falls back to PLATFORM_LAND_DEFAULTS and is badged as ours, never
    // shown as the operator's own rule.
    //
    // The wedge vertical had NO section here until 2026-08-19, which is why
    // blindOfferCalculator hardcoded its costs — the numbers reached the
    // customer as netProfit and roi with nothing marking them as defaults.
    landDeal?: {
      closingAtBuyPct?: number; // acquisition closing as a percent of price, e.g. 2
      dispositionCostPct?: number; // resale closing + marketing, percent of sale, e.g. 8
      holdMonths?: number; // whole months held from close to resale
      monthlyHoldingPctOfSale?: number; // carry per month as a percent of sale price
      targetProfitPct?: number; // profit to aim for, percent of sale (fairLandOffer.ts)
    };
  }>(),
  // ─── Per-tenant constitutional / alignment preferences (Tahoe L11) ────
  // Schema-bind landed ahead of any consumer. Quinn's horizon vision is
  // per-tenant customization of the 12 customer immutables + per-tenant
  // tuning of how strictly downstream LLM screeners interpret them (e.g.
  // a banking-vertical tenant may require stricter #12 fiduciary-advice
  // screening; a marketing-only tenant may opt into a stricter #11 get-
  // rich-quick filter for outbound copy). The shape is intentionally a
  // generic jsonb-bag today; downstream schema migrations can lift
  // sub-fields into typed columns once the UI consumer ships. Defaults
  // to '{}' so legacy orgs behave identically (canonical immutables apply
  // unchanged). NOT NULL with DEFAULT '{}' so consumers can read without
  // null-checking.
  alignmentPreferences: jsonb("alignment_preferences").$type<{
    // Future shape (none of these are read today — schema-bind only):
    //   immutableOverrides?: Record<number, {
    //     stricterThanDefault?: boolean;
    //     additionalContext?: string;       // appended to screener prompt
    //   }>;
    //   verticalProfile?: "land" | "notes" | "banking" | "marketing";
    //   alignmentReviewerNotes?: string;
    [key: string]: unknown;
  }>().notNull().default({}),
  // ─── Tahoe E5: per-tenant theming (TenantThemeProvider) ──────────────
  // Distinct from white_label_configs (reseller/Kim tenants on custom
  // domains). These are first-party org-level brand affordances every org
  // can set from Settings → Appearance: an accent color, a logo, and a
  // density preference. Applied client-side by TenantThemeProvider as CSS
  // custom properties / data-attributes — NEVER hardcoded colors. All
  // nullable so legacy orgs render the default theme unchanged. The accent
  // is stored as a hex string ("#2563eb"); the provider converts it to the
  // HSL component form the design tokens expect.
  brandAccentColor: text("brand_accent_color"), // hex, e.g. "#2563eb"; null = theme default
  brandLogoUrl: text("brand_logo_url"),         // absolute URL; shown in nav/topbar when set
  brandDensity: text("brand_density"),          // 'compact' | 'comfortable' | 'adaptive' | null (default)
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
}, (table) => [
  // The hottest lookup in the product: getOrCreateOrg resolves the caller's
  // organization by owner on nearly every authenticated request
  // (server/middleware/getOrCreateOrg.ts:116 → storage.getOrganizationByOwner).
  // It ran as a sequential scan — invisible at a handful of tenants, linear in
  // customer count forever after (2026-09-04 review).
  index("organizations_owner_id_idx").on(table.ownerId),
  // Every Stripe webhook resolves the org by customer id before it can apply
  // an invoice, a subscription change or a dunning transition.
  index("organizations_stripe_customer_id_idx").on(table.stripeCustomerId),
]);

// Team members within an organization
//
// Phase 3 Week 14 (Liana §1+§3, Reyna §1): standardized to 4 pragmatic roles
// + a 5th `va` role for outsourced VAs / contractors:
//
//   owner   — full control of org (billing, ownership transfer, delete)
//   admin   — full operational control except billing & ownership transfer
//   member  — full operational, cannot change member roles
//   viewer  — read-only across the CRM
//   va      — like member, but optionally limited to assigned-leads-only when
//             `viewOnlyAssignedLeads = true`. Used for outsourced VAs who
//             should never see the full lead pool.
//
// Legacy role values (`acquisitions`, `marketing`, `finance`) were retired in
// migration 0050. Existing rows are remapped to `member`. The `roleGuard`
// middleware now treats those legacy strings as `member` for backward compat
// at the read path (in case any unmigrated row sneaks in via replica lag).
export const teamMembers = pgTable("team_members", {
  id: serial("id").primaryKey(),
  organizationId: integer("organization_id").references(() => organizations.id, { onDelete: "cascade" }).notNull(),
  userId: text("user_id").notNull(), // Replit user ID
  email: text("email"),
  displayName: text("display_name"),
  role: text("role").notNull().default("member"), // owner | admin | member | viewer | va
  permissions: jsonb("permissions").$type<string[]>(),
  // Per-member OVERRIDE of the role's assigned-leads-only default. NULL means
  // "no override — use the role's default" (`va` → true), which is what every
  // new row gets; an owner/admin sets true/false deliberately. The effective
  // value is computed in ONE place, `resolveViewOnlyAssignedLeads` in
  // server/utils/permissions.ts — never read this column as the answer. When
  // effective, every lead read/write is limited to `assignedTo = teamMember.id`.
  // Nullable since migration 0269 (previously NOT NULL DEFAULT false, which
  // took precedence over the role default).
  viewOnlyAssignedLeads: boolean("view_only_assigned_leads"),
  isActive: boolean("is_active").notNull().default(true),
  invitedAt: timestamp("invited_at").defaultNow(),
  joinedAt: timestamp("joined_at"),
});

// ─── Org Co-Owners (Blanco §1) ────────────────────────────────────────────────
// A separate relation from team_members because co-ownership is a billing /
// ownership concept distinct from operational role. Co-owners get:
//   - dual billing-card visibility (each can update payment method)
//   - dual tax-contact visibility (each visible on the 1099 issuer side)
//   - LLC EIN on Stripe customer (deferred to a billing follow-up)
//
// A co-owner row does NOT grant operational permissions on its own — the
// linked user must also have an `owner` role in `team_members` for normal
// route access. The presence of a row in `org_co_owners` is what unlocks
// the dual-billing / dual-tax-contact UX.
export const orgCoOwners = pgTable("org_co_owners", {
  id: serial("id").primaryKey(),
  organizationId: integer("organization_id").references(() => organizations.id, { onDelete: "cascade" }).notNull(),
  userId: text("user_id").notNull(),
  addedAt: timestamp("added_at").defaultNow().notNull(),
  addedBy: text("added_by").notNull(), // userId of the owner who added them
}, (table) => ({
  byOrgUser: uniqueIndex("idx_org_co_owners_org_user").on(table.organizationId, table.userId),
}));

export type OrgCoOwner = typeof orgCoOwners.$inferSelect;
export type InsertOrgCoOwner = typeof orgCoOwners.$inferInsert;

// Pending seat invitations — email-addressed invites that attach the user
// to this org on first sign-in after they click the invite link.
export const organizationInvitations = pgTable("organization_invitations", {
  id: serial("id").primaryKey(),
  organizationId: integer("organization_id").references(() => organizations.id, { onDelete: "cascade" }).notNull(),
  email: text("email").notNull(),
  role: text("role").notNull().default("member"), // owner, admin, member, viewer, acquisitions, marketing, finance
  /**
   * @deprecated Plaintext invite token. Retained ONLY for tolerant validation
   * of legacy rows created before invite-token hashing landed (Pelle G/H/I).
   * New rows leave this NULL and store SHA-256 in inviteTokenHash. The accept
   * path lazy-migrates legacy rows on first hit (see routes-organization.ts).
   * A follow-up migration will drop this column once telemetry confirms zero
   * remaining plaintext rows.
   */
  token: text("token").unique(),
  /** SHA-256 hex of the plaintext invite token. Plaintext lives in the email/URL only. */
  inviteTokenHash: text("invite_token_hash"),
  /** Last 4 chars of the plaintext token, safe to display in audit logs / support UI. */
  inviteTokenLast4: text("invite_token_last4"),
  invitedByUserId: text("invited_by_user_id"),
  status: text("status").notNull().default("pending"), // pending, accepted, revoked, expired
  createdAt: timestamp("created_at").defaultNow().notNull(),
  expiresAt: timestamp("expires_at").notNull(),
  acceptedAt: timestamp("accepted_at"),
  acceptedByUserId: text("accepted_by_user_id"),
});

// EMAIL EVENTS + SUPPRESSIONS (SendGrid event webhook) → shared/schema/comms-email.ts (DEFECT-0048)

// OUTBOUND EMAIL LOG — Tahoe E10 lifecycle email registry → shared/schema/comms-email.ts (DEFECT-0048)

// MARKETING TOUCH — acquisition event substrate (Soren, 2026-06-06) → shared/schema/comms-email.ts (DEFECT-0048)

// ELEONORA DELIVERABILITY — Phase 1 §10 / Week 7-8 → shared/schema/comms-email.ts (DEFECT-0048)

// VERIFIED SENDERS (Email & SMS) → shared/schema/comms-email.ts (DEFECT-0048)

// ============================================
// CRM: LEADS & CONTACTS
// ============================================

// Leads (sellers and buyers)
export const leads = pgTable("leads", {
  id: serial("id").primaryKey(),
  organizationId: integer("organization_id").references(() => organizations.id, { onDelete: "cascade" }).notNull(),
  type: text("type").notNull().default("seller"), // seller, buyer
  firstName: text("first_name").notNull(),
  lastName: text("last_name").notNull(),
  email: text("email"),
  phone: text("phone"),
  // STORED generated column, declared with migration 0051's exact expression
  // so a database built by `drizzle-kit push` gets the same column production
  // has (pinned by tests/unit/phoneNormalizedMatchesMigration.test.ts). As a
  // plain column a push-built database left it NULL, and inbound-SMS STOP
  // matching (findLeadsByPhoneLast10) found no lead. Never written from JS:
  // Drizzle leaves generated columns out of insert and update types.
  phoneNormalized: text("phone_normalized").generatedAlwaysAs(
    sql`regexp_replace(coalesce(phone, ''), '[^0-9]', '', 'g')`,
  ),
  address: text("address"),
  city: text("city"),
  state: text("state"),
  zip: text("zip"),
  status: text("status").notNull().default("new"),
  // Seller statuses: new, mailed, responded, negotiating, accepted, closed, dead
  // Buyer statuses: new, interested, qualified, under_contract, closed, dead
  source: text("source"), // tax_list, referral, website, facebook, craigslist, etc.
  campaignId: integer("campaign_id"),
  notes: text("notes"),
  tags: jsonb("tags").$type<string[]>(),
  assignedTo: integer("assigned_to"), // team member ID
  lastContactedAt: timestamp("last_contacted_at"),
  // Assessor's Parcel Number — captured by the CSV importer for tax-
  // delinquent / county lists where APN is the canonical de-dup key.
  // Nullable because the manual-add path doesn't require it; APN
  // uniqueness is enforced PER ORG inside the importer (not via a DB
  // unique index — multiple orgs may legitimately import the same
  // parcel as a lead).
  apn: text("apn"),

  // Parcel / property enrichment fields (populated from parcel-of-record data —
  // county GIS or Regrid via the provider registry, or tax-delinquent imports).
  // estimatedValue is a derived ESTIMATE, never a quoted comp.
  county: text("county"),
  propertyAddress: text("property_address"),
  taxDelinquent: boolean("tax_delinquent"),
  estimatedValue: numeric("estimated_value"),
  acreage: numeric("acreage"),
  // Migration 0286 — the county's ASSESSED value, as a list states it. A
  // different fact from estimatedValue (a market estimate): an import maps
  // "Assessed Value" / "Total Assessed" here and "Market Value" there, never
  // one into the other (shared/leads/parcelFacts.ts). Amount owed and years
  // delinquent are what the list says, null when it says nothing.
  assessedValue: numeric("assessed_value", { precision: 14, scale: 2 }),
  taxDelinquentAmount: numeric("tax_delinquent_amount", { precision: 12, scale: 2 }),
  taxDelinquentYears: integer("tax_delinquent_years"),

  // Campaign attribution tracking
  sourceTrackingCode: text("source_tracking_code"), // Links to campaign.trackingCode
  sourceCampaignId: integer("source_campaign_id"), // Links to the campaign that generated this lead
  sourceMailPieceId: integer("source_mail_piece_id"), // FK to mailingOrderPieces — direct mail attribution
  
  // Lead Scoring & Nurturing
  score: integer("score"), // 0-100 lead score
  scoreFactors: jsonb("score_factors").$type<{
    responseRecency?: number;
    emailEngagement?: number;
    sourceBonus?: number;
    statusBonus?: number;
    recencyPenalty?: number;
    total?: number;
  }>(),
  lastScoreAt: timestamp("last_score_at"),
  emailOpens: integer("email_opens").default(0),
  emailClicks: integer("email_clicks").default(0),
  responses: integer("responses").default(0),
  nurturingStage: text("nurturing_stage").default("new"), // hot, warm, cold, dead, new
  nextFollowUpAt: timestamp("next_follow_up_at"),
  lastAIMessageAt: timestamp("last_ai_message_at"),
  
  // TCPA Compliance (20.2)
  tcpaConsent: boolean("tcpa_consent").default(false),
  consentDate: timestamp("consent_date"),
  consentSource: text("consent_source"), // website, phone, written, imported
  optOutDate: timestamp("opt_out_date"),
  optOutReason: text("opt_out_reason"),
  doNotContact: boolean("do_not_contact").default(false),
  // When they asked for no more letters (migration 0332). Letters only: every
  // other channel has its own rule. Written by services/channelStop.ts.
  mailOptOutDate: timestamp("mail_opt_out_date"),
  // Roadmap W1.5 (2026-07): IANA timezone for TCPA quiet-hours (8am–9pm
  // RECIPIENT-local). Area-code inference is unreliable post-number-porting;
  // this column is the honest source — populated from the mailing address
  // (enrichment follow-up) or set manually. Null → area-code fallback.
  timezone: text("timezone"),

  // W5b (migration 0280) — the language outreach to this owner is written in.
  // Set ONLY by the customer (`customer_choice`) or recorded from what the
  // owner said (`owner_stated`), through PATCH /api/leads/:id/outreach-language.
  // NEVER inferred from a name, surname or place (a national-origin proxy under
  // the Fair Housing Act); shared/outreach/outreachLanguage.ts is the one
  // resolver and tests/unit/outreachLanguageNoInference.test.ts holds the
  // population of writers. Null = not chosen, which resolves to English.
  outreachLanguage: text("outreach_language"), // 'en' | 'es' | null
  outreachLanguageSource: text("outreach_language_source"), // 'customer_choice' | 'owner_stated' | null
  outreachLanguageSetAt: timestamp("outreach_language_set_at"),
  
  // Soft delete support for safe bulk operations with recovery
  deletedAt: timestamp("deleted_at"), // null = active, timestamp = soft deleted
  deletedBy: text("deleted_by"), // user ID who performed the deletion

  // ─── Tax / 1099 recipient identity ─────────────────────────────────────────
  // When a lead is also a borrower on a note, their TIN is required to issue
  // a 1099-INT (interest > $600). Stored encrypted (AES-256-GCM) via
  // server/services/configManager.ts encryptValue / decryptValue.
  taxId: text("tax_id"), // ciphertext of the recipient TIN (SSN/EIN/ITIN)
  taxIdType: text("tax_id_type"), // 'SSN' | 'EIN' | 'ITIN'

  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
}, (table) => [
  index("leads_org_idx").on(table.organizationId),
  index("leads_status_idx").on(table.status),
  index("leads_created_at_idx").on(table.createdAt),
  index("leads_email_idx").on(table.email),
  index("leads_source_campaign_idx").on(table.sourceCampaignId),
  index("leads_org_updated_idx").on(table.organizationId, table.updatedAt),
  index("leads_score_idx").on(table.score),
  // P1-15 (Phase 3 Week 7-8) — composite indexes matching real call-sites.
  // Migration: 0045_index_audit.sql.
  index("leads_org_status_created_idx").on(table.organizationId, table.status, table.createdAt),
  index("leads_org_assigned_status_idx").on(table.organizationId, table.assignedTo, table.status),
]);

// Lead activity/interactions log
export const leadActivities = pgTable("lead_activities", {
  id: serial("id").primaryKey(),
  leadId: integer("lead_id").references(() => leads.id, { onDelete: "cascade" }).notNull(),
  organizationId: integer("organization_id").references(() => organizations.id).notNull(),
  type: text("type").notNull(), // email_sent, sms_sent, call_made, note_added, status_changed, offer_sent
  description: text("description"),
  metadata: jsonb("metadata"),
  performedBy: integer("performed_by"), // team member ID or null for automated
  createdAt: timestamp("created_at").defaultNow(),
});

// LEAD SCORING (Betty-style) → shared/schema/deal-lifecycle.ts (DEFECT-0048)

// ============================================
// INVENTORY: PROPERTIES & DEALS
// ============================================

// Properties in inventory
export const properties = pgTable("properties", {
  id: serial("id").primaryKey(),
  organizationId: integer("organization_id").references(() => organizations.id, { onDelete: "cascade" }).notNull(),
  
  // Core property info
  apn: text("apn").notNull(), // Assessor's Parcel Number
  legalDescription: text("legal_description"),
  county: text("county").notNull(),
  state: text("state").notNull(),
  address: text("address"),
  city: text("city"),
  zip: text("zip"),
  subdivision: text("subdivision"),
  lotNumber: text("lot_number"),

  // Subdivider vertical SD-1 — Brigid: "one parent → many children, AcreOS
  // does not know that." Adding the parent/child link is the deal-killer
  // fix. parentParcelId is null for normal parcels (every existing user) and
  // set to the parent parcel's id for child lots created by a subdivision.
  // childLotNumber is the within-subdivision lot number (e.g. "Lot 12") and
  // subdivisionPlanId points at the saved plan that produced this lot.
  parentParcelId: integer("parent_parcel_id").references((): any => properties.id, { onDelete: "set null" }),
  childLotNumber: text("child_lot_number"),
  subdivisionPlanId: varchar("subdivision_plan_id"),

  // Size & Characteristics
  sizeAcres: numeric("size_acres").notNull(),
  zoning: text("zoning"),
  terrain: text("terrain"), // flat, rolling, mountainous
  roadAccess: text("road_access"), // paved, gravel, dirt, none
  utilities: jsonb("utilities").$type<{
    electric?: boolean;
    water?: boolean;
    sewer?: boolean;
    gas?: boolean;
  }>(),
  
  // Status & Pipeline
  status: text("status").notNull().default("prospect"), 
  // prospect, due_diligence, offer_sent, under_contract, owned, listed, sold
  
  // Financial
  assessedValue: numeric("assessed_value"),
  marketValue: numeric("market_value"),
  purchasePrice: numeric("purchase_price"),
  purchaseDate: timestamp("purchase_date"),
  listPrice: numeric("list_price"),
  soldPrice: numeric("sold_price"),
  soldDate: timestamp("sold_date"),
  
  // Seller info (if applicable)
  sellerId: integer("seller_id").references(() => leads.id),
  buyerId: integer("buyer_id").references(() => leads.id),
  
  // Due diligence
  dueDiligenceStatus: text("due_diligence_status").default("pending"),
  dueDiligenceData: jsonb("due_diligence_data").$type<{
    titleClear?: boolean;
    noLiens?: boolean;
    noEnvironmentalIssues?: boolean;
    accessVerified?: boolean;
    taxesCurrent?: boolean;
    checklistCompleted?: boolean;
    notes?: string;
    // r7 Ingrid WF-R7-001: structured distress indicators. Stored
    // on the existing jsonb column to avoid a schema migration.
    // Shapes for cycle-4 distress renderer on the property detail.
    distress?: {
      taxDelinquent?: boolean;
      taxDelinquentYears?: number;
      taxPrincipalCents?: number;
      taxPenaltyCents?: number;
      taxInterestCents?: number;
      taxPayoffAsOf?: string; // ISO date
      probate?: boolean;
      codeViolation?: boolean;
      source?: string; // e.g. "county-assessor-2026-03"
      updatedAt?: string; // ISO date
      // Cycle 5 r2 Priya / r3 Sofia: tax-delinquent specialists need
      // the full lien / auction lifecycle, not just a payoff number.
      lienState?: "tax-lien" | "tax-deed"; // enum
      lienSoldDate?: string; // ISO — only for tax-lien states
      lienHolder?: string; // party holding the lien certificate (investor or the county)
      redemptionDeadline?: string; // ISO — after which foreclosure can proceed
      auctionDate?: string; // ISO — upcoming tax-deed auction, if scheduled
      openingBid?: number; // cents — tax-deed auction opening bid
    };
  }>(),
  
  // Marketing
  description: text("description"),
  highlights: jsonb("highlights").$type<string[]>(),
  photos: jsonb("photos").$type<string[]>(),
  virtualTourUrl: text("virtual_tour_url"),
  
  // GPS coordinates
  latitude: numeric("latitude"),
  longitude: numeric("longitude"),
  
  // Parcel boundary data (GeoJSON polygon from Regrid)
  parcelBoundary: jsonb("parcel_boundary").$type<{
    type: "Polygon" | "MultiPolygon";
    coordinates: number[][][] | number[][][][];
  }>(),
  parcelCentroid: jsonb("parcel_centroid").$type<{
    lat: number;
    lng: number;
  }>(),
  parcelData: jsonb("parcel_data").$type<{
    regridId?: string;
    owner?: string | null;
    ownerAddress?: string;
    taxAmount?: string;
    lastUpdated?: string;
  }>(),
  
  // Enrichment data (from PropertyEnrichmentService - free public data sources)
  enrichmentData: jsonb("enrichment_data"),
  enrichmentStatus: text("enrichment_status"), // pending, processing, complete, failed
  enrichedAt: timestamp("enriched_at"),

  // Structural fields (all nullable — populated by ATTOM/BatchData providers)
  bedrooms: integer("bedrooms"),
  bathrooms: numeric("bathrooms"),
  squareFeet: integer("square_feet"),
  yearBuilt: integer("year_built"),
  stories: integer("stories"),
  garageSpaces: integer("garage_spaces"),
  lotSizeSqFt: integer("lot_size_sq_ft"),
  structureType: text("structure_type"), // sfr, duplex, triplex, fourplex, condo, townhouse, commercial, mixed_use, vacant_land
  condition: text("condition"), // excellent, good, fair, poor, distressed
  afterRepairValue: numeric("after_repair_value"),
  estimatedRepairCost: numeric("estimated_repair_cost"),
  monthlyRent: numeric("monthly_rent"),
  capRate: numeric("cap_rate"),
  noi: numeric("noi"),

  // Glenn Okonkwo audit: federal lead-paint disclosure trigger.
  // 24 CFR §35.92 / 40 CFR §745.107 — every pre-1978 residential lease
  // MUST include the EPA lead-paint pamphlet acknowledgment. EPA fines
  // can reach $16K+ per violation; the platform must never let a
  // pre-1978 lease execute without the addendum attached.
  // Derived from yearBuilt: yearBuilt < 1978 → true; >= 1978 → false;
  // null when yearBuilt is unknown (don't claim a duty without evidence).
  requiresLeadPaintDisclosure: boolean("requires_lead_paint_disclosure"),

  // Entity ownership tracking
  owningEntity: text("owning_entity"), // "Smith Land LLC", "Smith IRA LLC", etc.

  // Indian-Country / federal trust land status (Aniyah §2 — 25 USC §177, 25 CFR §152).
  // Tribal trust, individual trust, and restricted-fee parcels are NOT alienable
  // under standard fee-simple rules. Auto-AVM, blind-offer generation, and
  // contract auto-doc must be blocked unless landStatus === 'fee'. The default
  // is 'unknown' so existing rows safely block automation until a human verifies.
  // TODO(LAR-overlay): Phase B will auto-set this from the BIA Land Area
  // Representations shapefile overlay. For now this is a manual-verification field.
  landStatus: text("land_status").notNull().default("unknown"),

  // Soft delete
  deletedAt: timestamp("deleted_at"),
  deletedBy: text("deleted_by"),

  // Timestamps
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
}, (table) => [
  index("properties_org_idx").on(table.organizationId),
  index("properties_status_idx").on(table.status),
  index("properties_apn_idx").on(table.apn),
  index("properties_created_at_idx").on(table.createdAt),
  // P1-15 (Phase 3 Week 7-8) — composite indexes matching real call-sites.
  // Migration: 0045_index_audit.sql.
  index("properties_org_land_status_idx").on(table.organizationId, table.landStatus),
  index("properties_org_status_created_idx").on(table.organizationId, table.status, table.createdAt),
]);

// Deals/Transactions (acquisition or disposition)
export const deals = pgTable("deals", {
  id: serial("id").primaryKey(),
  organizationId: integer("organization_id").references(() => organizations.id, { onDelete: "cascade" }).notNull(),
  propertyId: integer("property_id").references(() => properties.id, { onDelete: "restrict" }).notNull(),
  type: text("type").notNull(), // acquisition, disposition
  status: text("status").notNull().default("negotiating"),
  // negotiating, offer_sent, countered, accepted, in_escrow, closed, cancelled
  
  // Offer details
  offerAmount: numeric("offer_amount"),
  offerDate: timestamp("offer_date"),
  counterAmount: numeric("counter_amount"),
  acceptedAmount: numeric("accepted_amount"),
  
  // Closing details
  closingDate: timestamp("closing_date"),
  closingCosts: numeric("closing_costs"),
  titleCompany: text("title_company"),
  escrowNumber: text("escrow_number"),
  
  // Documents
  documents: jsonb("documents").$type<{
    name: string;
    url: string;
    type: string;
    uploadedAt: string;
  }[]>(),
  
  // ROI Analysis Results
  analysisResults: jsonb("analysis_results").$type<{
    purchasePrice: number;
    downPayment: number;
    financedAmount: number;
    interestRate: number;
    holdingCostsMonthly: number;
    holdingPeriodMonths: number;
    improvementCosts: number;
    expectedSalePrice: number;
    totalInvestment: number;
    totalCost: number;
    grossProfit: number;
    netProfit: number;
    roiPercent: number;
    annualizedRoi: number;
    cashOnCashReturn: number;
    calculatedAt: string;
  }>(),
  
  // Property enrichment data (flood zones, hazards, demographics, etc.)
  enrichmentData: jsonb("enrichment_data").$type<{
    enrichedAt?: string;
    lookupTimeMs?: number;
    hazards?: {
      floodZone?: string;
      floodRisk?: "low" | "medium" | "high";
      wetlandsPresent?: boolean;
      wetlandsPercentage?: number;
      earthquakeRisk?: "low" | "medium" | "high";
      wildfireRisk?: "low" | "medium" | "high";
      overallRiskScore?: number;
      overallRiskLevel?: "low" | "medium" | "high";
    };
    environment?: {
      soilType?: string;
      soilSuitability?: string;
      epaFacilitiesNearby?: number;
      epaRiskLevel?: "low" | "medium" | "high";
    };
    infrastructure?: {
      nearestHospitalMiles?: number;
      nearestFireStationMiles?: number;
      nearestSchoolMiles?: number;
      accessScore?: number;
    };
    demographics?: {
      population?: number;
      medianIncome?: number;
      medianHomeValue?: number;
    };
    scores?: {
      investmentScore?: number;
      developmentScore?: number;
      riskScore?: number;
      overallScore?: number;
    };
    errors?: Record<string, string>;
  }>(),
  enrichmentStatus: text("enrichment_status"), // pending, completed, failed
  enrichedAt: timestamp("enriched_at"),
  
  notes: text("notes"),
  assignedTo: integer("assigned_to"),

  // ── agent_investor: client vs. own book (migration 0226) ──────────────────
  // 'client' = a brokerage transaction that earns a commission; 'own_investment'
  // = the agent's OWN buy/sell, which is their own P&L and NEVER a commission.
  // NULL (the default, and every pre-0226 row) is treated as 'client' — that is
  // what a deal always was — so the presence of 'own_investment' is the only
  // signal, and nothing is inferred from absence.
  dealBook: text("deal_book"), // 'client' | 'own_investment' | null

  // ── agent_investor: dual-agency disclosure TRACKER (migration 0226) ───────
  // RECORD-ONLY. These columns store what the operator asserts and uploads —
  // AcreOS does not generate, send, or e-sign any disclosure (legal-signing is
  // founder-only). `dualAgencySide` is which side the agent represented
  // ('seller' | 'buyer' | 'dual'); `disclosureAcknowledgedAt` is a recorded
  // acknowledgement date (operator-set, not a signature); `disclosureDocRef` is
  // a reference (URL/id) to a document the OPERATOR uploaded elsewhere — never
  // generated here. All nullable; a deal carries at most one such record, so
  // these are columns, not a table.
  dualAgencySide: text("dual_agency_side"), // 'seller' | 'buyer' | 'dual' | null
  disclosureAcknowledgedAt: timestamp("disclosure_acknowledged_at"),
  disclosureDocRef: text("disclosure_doc_ref"),

  deletedAt: timestamp("deleted_at"),
  deletedBy: text("deleted_by"),
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
}, (table) => [
  index("deals_org_idx").on(table.organizationId),
  index("deals_status_idx").on(table.status),
  index("deals_created_at_idx").on(table.createdAt),
  // agent_investor pipeline filter: "my client deals under contract" reads by
  // (org, book). Org-LEADING per the shard-readiness invariant.
  index("deals_org_book_idx").on(table.organizationId, table.dealBook),
]);

// ============================================
// FINANCE: NOTES & PAYMENTS
// ============================================

// Seller-financed notes
export const notes = pgTable("notes", {
  id: serial("id").primaryKey(),
  organizationId: integer("organization_id").references(() => organizations.id, { onDelete: "cascade" }).notNull(),
  propertyId: integer("property_id").references(() => properties.id, { onDelete: "set null" }),
  borrowerId: integer("borrower_id").references(() => leads.id, { onDelete: "set null" }),
  
  // Note terms
  originalPrincipal: numeric("original_principal").notNull(),
  currentBalance: numeric("current_balance").notNull(),
  interestRate: numeric("interest_rate").notNull(), // Annual percentage
  termMonths: integer("term_months").notNull(),
  monthlyPayment: numeric("monthly_payment").notNull(),
  
  // Additional fees
  serviceFee: numeric("service_fee").default("0"), // Monthly note servicing fee
  lateFee: numeric("late_fee").default("0"),
  gracePeriodDays: integer("grace_period_days").default(10),

  // Property Tax Escrow (Payment processing)
  // Collects pro-rated property taxes monthly from borrower alongside loan payment
  taxEscrowEnabled: boolean("tax_escrow_enabled").default(false),
  annualPropertyTax: numeric("annual_property_tax").default("0"), // Annual tax amount for this property
  monthlyTaxEscrow: numeric("monthly_tax_escrow").default("0"), // = annualPropertyTax / 12
  taxEscrowBalance: numeric("tax_escrow_balance").default("0"), // Accumulated escrow balance
  taxEscrowAccountId: text("tax_escrow_account_id"), // Reference to escrow account
  lastTaxPaymentDate: timestamp("last_tax_payment_date"), // Last time taxes were paid from escrow
  nextTaxDueDate: timestamp("next_tax_due_date"), // Next county tax due date
  taxPaymentYear: integer("tax_payment_year"), // Tax year currently being escrowed
  countyTaxPortalUrl: text("county_tax_portal_url"), // Direct link to county payment portal
  
  // Dates
  startDate: timestamp("start_date").notNull(),
  firstPaymentDate: timestamp("first_payment_date").notNull(),
  nextPaymentDate: timestamp("next_payment_date"),
  maturityDate: timestamp("maturity_date"),
  
  // Status
  status: text("status").notNull().default("active"), 
  // pending, active, paid_off, defaulted, foreclosed
  
  // Down payment tracking
  downPayment: numeric("down_payment").default("0"),
  downPaymentReceived: boolean("down_payment_received").default(false),
  
  // Payment method info (for automation)
  paymentMethod: text("payment_method"), // ach_actum, ach_authorize, card_stripe, card_authorize, manual
  paymentAccountId: text("payment_account_id"), // Reference to stored payment method (primary)
  autoPayEnabled: boolean("auto_pay_enabled").default(false),

  // Fallback payment cascade (Payment cascade)
  // If primary payment fails, system tries fallback accounts in order
  fallbackPaymentAccounts: jsonb("fallback_payment_accounts").$type<{
    profileId: string;
    method: "ach_actum" | "ach_authorize" | "card_stripe" | "card_authorize";
    last4?: string;
    bankName?: string;
    order: number; // 1 = first fallback, 2 = second, etc.
    isActive: boolean;
  }[]>(),
  
  // Amortization schedule stored as JSON
  amortizationSchedule: jsonb("amortization_schedule").$type<{
    paymentNumber: number;
    dueDate: string;
    payment: number;
    principal: number;
    interest: number;
    balance: number;
    status: string; // pending, paid, late, missed
  }[]>(),
  
  // Portal access token for borrowers
  accessToken: text("access_token").unique(),
  
  // Pending checkout session ID for webhook verification
  pendingCheckoutSessionId: text("pending_checkout_session_id"),

  // The payment link that is out for this note (services/borrower/notePaymentLink.ts):
  // a Stripe Payment Link on the lender's own account, or `choice_…`, the code of
  // our page where the borrower picks an amount. Null when none is.
  paymentLinkId: text("payment_link_id"),
  
  // Delinquency tracking
  lastReminderSentAt: timestamp("last_reminder_sent_at"),
  reminderCount: integer("reminder_count").default(0),
  daysDelinquent: integer("days_delinquent").default(0),
  delinquencyStatus: text("delinquency_status").default("current"), // current, early_delinquent, delinquent, seriously_delinquent, default_candidate
  
  // Entity ownership tracking
  owningEntity: text("owning_entity"), // "Smith Land LLC", "Smith IRA LLC", etc.

  // ── Close & Carry — Deal→Note lifecycle bridge ─────────────────────────────
  // The deal that originated this note. When a seller-financed deal closes in
  // the Deals door, "Carry this note" one-click-originates the serviced note
  // (POST /api/notes/from-deal/:dealId) and stamps the originating deal here so
  // the two halves of the lifecycle stay one continuous object — no re-keying.
  // The reverse view (deal → originated note) resolves by querying notes WHERE
  // originating_deal_id = deal.id (org-scoped). ON DELETE SET NULL: deleting the
  // deal must never cascade-destroy a live serviced note — the ledger outlives
  // its origination record.
  originatingDealId: integer("originating_deal_id").references(() => deals.id, { onDelete: "set null" }),

  // ── ATR (Ability-to-Repay) safe-harbor attestation ─────────────────────
  // Reg-Z §1026.43(c): for every consumer-purpose closed-end credit secured
  // by a dwelling, the creditor must make a reasonable, good-faith
  // determination at consummation that the borrower has the ability to
  // repay. ATR documentation must be retained for 3 years (§1026.25(c)(3)).
  // QM (Qualified Mortgage) status provides a presumption of compliance;
  // non-QM exposes the lender (and any assignee) to a borrower defense
  // under §1026.43(e)(5) for the life of the loan.
  atrDetermination: jsonb("atr_determination").$type<{
    // The eight statutory factors (§1026.43(c)(2)). Operators capture
    // current values + sources; AcreOS does not opine on sufficiency.
    currentOrReasonablyExpectedIncomeCents: number;
    currentEmploymentStatus: string;
    monthlyMortgagePaymentCents: number;
    monthlyPaymentSimultaneousLoansCents: number;
    monthlyPaymentMortgageRelatedObligationsCents: number; // taxes, insurance, HOA, MI
    currentDebtObligationsAlimonyChildSupportCents: number;
    monthlyDtiOrResidualIncomeCents: number; // DTI-as-fraction OR residual-income basis
    creditHistorySummary: string; // free-text; FICO, tradeline summary, bankruptcy notes
    // Verification evidence — at least one document per factor where
    // §1026.43(c)(3) requires third-party records (income, employment).
    verificationDocuments: Array<{
      factor: string;
      documentType: string; // 'w2' | 'tax_return' | 'bank_statement' | 'pay_stub' | 'voe' | 'other'
      receivedDate: string; // ISO date
      storedAt?: string; // S3 / blob reference
    }>;
    // Qualified Mortgage classification (§1026.43(e)). When true, the
    // QM safe-harbor / rebuttable presumption applies and the lender is
    // protected against an ATR claim absent rebuttal proof.
    qmClassification: "general_qm" | "small_creditor_qm" | "seasoned_qm" | "non_qm" | null;
    // Attestation block — operator must affirm the determination was
    // made in good faith and is supported by the documents above.
    attestedBy: string;
    attestedByUserId: number;
    attestedAt: string; // ISO timestamp
    attestationText: string; // exact text the operator affirmed
  } | null>(),
  // Quick-filter index: true once a non-null ATR determination has been
  // captured. Servicing/audit surfaces use this to flag any note that
  // entered the book without one.
  atrDeterminationCompleted: boolean("atr_determination_completed").default(false),
  atrDeterminationCompletedAt: timestamp("atr_determination_completed_at"),

  // Exemption from §1026.43 — populated INSTEAD OF atrDetermination when the
  // note is statutorily out of scope:
  //   raw_land             — non-dwelling collateral; §1026.43 doesn't attach
  //   business_purpose     — non-consumer-purpose credit (§1026.43(a)(1)(i))
  //   commercial_borrower  — borrower is an entity (LLC, trust, corp), not a natural person
  //   legacy               — grandfather marker for pre-AcreOS originated notes (CSV import / migration)
  // NULL means no exemption claimed — origination then requires a full ATR
  // determination before the note can transition to 'active'. The DB-level
  // CHECK constraint added in 0099_notes_atr_origination_gate.sql enforces
  // that status='active' is impossible without one of these or
  // atr_determination_completed=true.
  atrExemptionCode: text("atr_exemption_code").$type<
    "raw_land" | "business_purpose" | "commercial_borrower" | "legacy" | null
  >(),

  // Optimistic locking — incremented on every balance-changing write
  version: integer("version").notNull().default(1),

  notes: text("notes_text"), // Renamed to avoid conflict with table name
  deletedAt: timestamp("deleted_at"),
  deletedBy: text("deleted_by"),
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
}, (table) => [
  index("notes_org_idx").on(table.organizationId),
  index("notes_status_idx").on(table.status),
  index("notes_borrower_idx").on(table.borrowerId),
  // Close & Carry: leading-org composite so "find this org's note originated
  // from deal X" (the reverse deal→note link) is a single index probe.
  index("notes_org_originating_deal_idx").on(table.organizationId, table.originatingDealId),
]);

// Payment transactions
export const payments = pgTable("payments", {
  id: serial("id").primaryKey(),
  organizationId: integer("organization_id").references(() => organizations.id).notNull(),
  noteId: integer("note_id").references(() => notes.id, { onDelete: "restrict" }).notNull(),
  
  // Payment details
  amount: numeric("amount").notNull(),
  principalAmount: numeric("principal_amount").notNull(),
  interestAmount: numeric("interest_amount").notNull(),
  feeAmount: numeric("fee_amount").default("0"),
  lateFeeAmount: numeric("late_fee_amount").default("0"),
  
  // Payment info
  paymentDate: timestamp("payment_date").notNull(),
  dueDate: timestamp("due_date").notNull(),
  paymentMethod: text("payment_method"), // ach, card, check, cash
  transactionId: text("transaction_id").unique(), // External processor transaction ID — unique prevents duplicate payments
  
  // Status
  status: text("status").notNull().default("pending"),
  // pending, processing, completed, failed, refunded

  failureReason: text("failure_reason"),
  processedAt: timestamp("processed_at"),
  createdAt: timestamp("created_at").defaultNow(),

  // ── Borrower chargeback (Stripe dispute) flag — migration 0313, autopilot
  // brief B-2. A dispute on the lender's OWN connected account flags THIS
  // ledger row "dispute opened — under review" instead of letting the books
  // silently diverge from Stripe. These columns are the whole dispute
  // record: Stripe's dispute id/status/reason/amount, the hard response
  // deadline (evidence_details.due_by), open/close stamps, and the
  // T-72h/T-24h escalation stamps the deadline sweep fires on. The dispute
  // path NEVER writes amount/balance/status — reversal stays a
  // founder/lender judgment, never an automatic posting.
  disputeId: text("dispute_id"),
  disputeStatus: text("dispute_status"), // Stripe's raw status: needs_response, under_review, won, lost, …
  disputeReason: text("dispute_reason"),
  disputeAmountCents: integer("dispute_amount_cents"),
  disputeDueBy: timestamp("dispute_due_by", { withTimezone: true }),
  disputeOpenedAt: timestamp("dispute_opened_at", { withTimezone: true }),
  disputeClosedAt: timestamp("dispute_closed_at", { withTimezone: true }),
  disputeEscalation72hAt: timestamp("dispute_escalation_72h_at", { withTimezone: true }),
  disputeEscalation24hAt: timestamp("dispute_escalation_24h_at", { withTimezone: true }),
}, (table) => [
  index("payments_note_idx").on(table.noteId),
  index("payments_status_idx").on(table.status),
  index("payments_due_date_idx").on(table.dueDate),
  index("payments_created_at_idx").on(table.createdAt),
]);

// Property tax escrow payments — tracks actual county tax payments made from escrow
export const taxEscrowPayments = pgTable("tax_escrow_payments", {
  id: serial("id").primaryKey(),
  organizationId: integer("organization_id").references(() => organizations.id).notNull(),
  noteId: integer("note_id").references(() => notes.id).notNull(),
  propertyId: integer("property_id").references(() => properties.id),

  taxYear: integer("tax_year").notNull(),
  installment: text("installment").default("annual"), // annual, first_half, second_half, quarterly
  amountPaid: numeric("amount_paid").notNull(),
  escrowBalanceUsed: numeric("escrow_balance_used").notNull(),
  shortfall: numeric("shortfall").default("0"), // if escrow insufficient
  excessRefunded: numeric("excess_refunded").default("0"),

  paymentDate: timestamp("payment_date").notNull(),
  countyConfirmationNumber: text("county_confirmation_number"),
  paymentMethod: text("payment_method").default("manual"), // manual, portal, check
  countyTaxPortalUrl: text("county_tax_portal_url"),

  notes: text("notes"),
  receiptUrl: text("receipt_url"),
  createdAt: timestamp("created_at").defaultNow(),
});

export const insertTaxEscrowPaymentSchema = createInsertSchema(taxEscrowPayments).omit({ id: true, createdAt: true });
export type InsertTaxEscrowPayment = z.infer<typeof insertTaxEscrowPaymentSchema>;
export type TaxEscrowPayment = typeof taxEscrowPayments.$inferSelect;

// Payment reminders for automated delinquency management
export const paymentReminders = pgTable("payment_reminders", {
  id: serial("id").primaryKey(),
  organizationId: integer("organization_id").references(() => organizations.id).notNull(),
  noteId: integer("note_id").references(() => notes.id).notNull(),
  borrowerId: integer("borrower_id").references(() => leads.id),
  
  // Reminder type and timing
  type: text("type").notNull(), // upcoming, due, late, final_warning
  scheduledFor: timestamp("scheduled_for").notNull(),
  sentAt: timestamp("sent_at"),
  
  // Delivery settings
  channel: text("channel").notNull().default("email"), // email, sms, both
  content: text("content"), // Generated message content
  
  // Status tracking
  status: text("status").notNull().default("scheduled"), // scheduled, sent, failed, cancelled
  failureReason: text("failure_reason"),
  
  createdAt: timestamp("created_at").defaultNow(),
});

export const insertPaymentReminderSchema = createInsertSchema(paymentReminders).omit({ id: true, createdAt: true });
export type InsertPaymentReminder = z.infer<typeof insertPaymentReminderSchema>;
export type PaymentReminder = typeof paymentReminders.$inferSelect;

// ============================================
// MARKETING CAMPAIGNS
// ============================================

// Marketing campaigns (direct mail, email, SMS)
export const campaigns = pgTable("campaigns", {
  id: serial("id").primaryKey(),
  organizationId: integer("organization_id").references(() => organizations.id, { onDelete: "cascade" }).notNull(),
  name: text("name").notNull(),
  type: text("type").notNull(), // direct_mail, email, sms, multi_channel
  status: text("status").notNull().default("draft"), // draft, scheduled, active, paused, completed
  
  // Unique tracking code for attribution (e.g., "CAMP-ABC123")
  trackingCode: text("tracking_code").unique(),
  
  // Target audience
  targetCriteria: jsonb("target_criteria").$type<{
    states?: string[];
    counties?: string[];
    leadStatus?: string[];
    leadType?: string[];
    tags?: string[];
  }>(),
  
  // Content
  subject: text("subject"),
  content: text("content"),
  templateId: text("template_id"),
  // W5b (migration 0280): the language this campaign's copy is written in,
  // chosen by the customer ('en' | 'es'; null = English). It picks the stock
  // templates offered; it is never derived from the audience.
  language: text("language"),
  // MMS attachments — array of public https URLs Twilio fetches and
  // attaches when sending. Currently constrained to 1 from the UI but
  // schema is array so we can lift the limit later without migration.
  mediaUrls: text("media_urls").array(),
  
  // Schedule
  scheduledDate: timestamp("scheduled_date"),
  completedDate: timestamp("completed_date"),
  
  // Metrics
  totalSent: integer("total_sent").default(0),
  totalDelivered: integer("total_delivered").default(0),
  totalOpened: integer("total_opened").default(0),
  totalClicked: integer("total_clicked").default(0),
  totalResponded: integer("total_responded").default(0),
  
  budget: numeric("budget"),
  spent: numeric("spent").default("0"),
  
  // Optimization tracking
  lastOptimizedAt: timestamp("last_optimized_at"),
  optimizationScore: integer("optimization_score"), // 0-100
  
  createdBy: integer("created_by"),
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
}, (table) => [
  index("campaigns_org_idx").on(table.organizationId),
  index("campaigns_status_idx").on(table.status),
]);

// Campaign optimizations (AI-powered suggestions)
export const campaignOptimizations = pgTable("campaign_optimizations", {
  id: serial("id").primaryKey(),
  organizationId: integer("organization_id").references(() => organizations.id).notNull(),
  campaignId: integer("campaign_id").references(() => campaigns.id).notNull(),
  
  type: text("type").notNull(), // content, timing, audience, budget
  suggestion: text("suggestion").notNull(),
  reasoning: text("reasoning").notNull(),
  priority: text("priority").notNull().default("medium"), // high, medium, low
  
  implemented: boolean("implemented").default(false),
  implementedAt: timestamp("implemented_at"),
  resultDelta: jsonb("result_delta").$type<{
    before?: {
      openRate?: number;
      clickRate?: number;
      responseRate?: number;
      costPerResponse?: number;
    };
    after?: {
      openRate?: number;
      clickRate?: number;
      responseRate?: number;
      costPerResponse?: number;
    };
  }>(),
  
  createdAt: timestamp("created_at").defaultNow(),
});

export const insertCampaignOptimizationSchema = createInsertSchema(campaignOptimizations).omit({ id: true, createdAt: true });
export type InsertCampaignOptimization = z.infer<typeof insertCampaignOptimizationSchema>;
export type CampaignOptimization = typeof campaignOptimizations.$inferSelect;

// Campaign responses (inbound responses for attribution tracking)
export const campaignResponses = pgTable("campaign_responses", {
  id: serial("id").primaryKey(),
  organizationId: integer("organization_id").references(() => organizations.id).notNull(),
  leadId: integer("lead_id").references(() => leads.id),
  campaignId: integer("campaign_id").references(() => campaigns.id, { onDelete: "cascade" }),
  
  // Response details
  channel: text("channel").notNull(), // call, text, email, webform
  responseDate: timestamp("response_date").notNull().defaultNow(),
  content: text("content"), // Message content or call notes
  
  // Attribution tracking
  trackingCode: text("tracking_code"), // The tracking code provided by the responder
  isAttributed: boolean("is_attributed").default(false), // Whether we successfully linked to a campaign
  
  // Contact info if no existing lead
  contactName: text("contact_name"),
  contactEmail: text("contact_email"),
  contactPhone: text("contact_phone"),
  
  // Metadata
  metadata: jsonb("metadata").$type<{
    callDuration?: number;
    sentiment?: string;
    followUpRequired?: boolean;
    notes?: string;
  }>(),
  
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
});

export const insertCampaignResponseSchema = createInsertSchema(campaignResponses).omit({ id: true, createdAt: true, updatedAt: true });
export type InsertCampaignResponse = z.infer<typeof insertCampaignResponseSchema>;
export type CampaignResponse = typeof campaignResponses.$inferSelect;

// Campaign delivery events (audit trail for sent messages)
export const campaignDeliveryEvents = pgTable("campaign_delivery_events", {
  id: serial("id").primaryKey(),
  campaignId: integer("campaign_id").references(() => campaigns.id).notNull(),
  leadId: integer("lead_id").references(() => leads.id).notNull(),
  channel: text("channel").notNull(), // email, sms, direct_mail
  status: text("status").notNull().default("sent"), // sent, delivered, bounced, complained, failed
  sentAt: timestamp("sent_at").defaultNow(),
  statusUpdatedAt: timestamp("status_updated_at").defaultNow(),
  metadata: jsonb("metadata"),
});

export const insertCampaignDeliveryEventSchema = createInsertSchema(campaignDeliveryEvents).omit({ id: true });
export type InsertCampaignDeliveryEvent = z.infer<typeof insertCampaignDeliveryEventSchema>;
export type CampaignDeliveryEvent = typeof campaignDeliveryEvents.$inferSelect;

// ============================================
// AI AGENTS & AUTOMATION
// ============================================

// AI Agent configurations
export const agentConfigs = pgTable("agent_configs", {
  id: serial("id").primaryKey(),
  organizationId: integer("organization_id").references(() => organizations.id).notNull(),
  agentType: text("agent_type").notNull(), 
  // due_diligence, marketing_writer, buyer_communicator, offer_generator, research
  
  name: text("name").notNull(),
  description: text("description"),
  isEnabled: boolean("is_enabled").notNull().default(true),
  
  // Configuration
  config: jsonb("config").$type<{
    systemPrompt?: string;
    temperature?: number;
    maxTokens?: number;
    channels?: string[]; // For buyer_communicator: email, sms, facebook, etc.
    autoReply?: boolean;
    workingHours?: { start: string; end: string };
    responseTemplates?: { trigger: string; response: string }[];
  }>(),
  
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
});

// AI Agent tasks/jobs
export const agentTasks = pgTable("agent_tasks", {
  id: serial("id").primaryKey(),
  organizationId: integer("organization_id").references(() => organizations.id).notNull(),
  agentConfigId: integer("agent_config_id").references(() => agentConfigs.id),
  agentType: text("agent_type").notNull(),
  
  // Task details
  status: text("status").notNull().default("pending"), 
  // pending, queued, processing, completed, failed, cancelled
  priority: integer("priority").default(5), // 1-10, lower is higher priority
  
  // Input/Output
  input: jsonb("input").notNull(),
  output: jsonb("output"),
  error: text("error"),
  
  // Related entities
  relatedLeadId: integer("related_lead_id").references(() => leads.id),
  relatedPropertyId: integer("related_property_id").references(() => properties.id),
  relatedDealId: integer("related_deal_id").references(() => deals.id),
  
  // Execution
  startedAt: timestamp("started_at"),
  completedAt: timestamp("completed_at"),
  executionTimeMs: integer("execution_time_ms"),
  
  // Human review
  requiresReview: boolean("requires_review").default(false),
  reviewedBy: integer("reviewed_by"),
  reviewedAt: timestamp("reviewed_at"),
  reviewNotes: text("review_notes"),
  
  createdAt: timestamp("created_at").defaultNow(),
}, (table) => [
  index("agent_tasks_org_idx").on(table.organizationId),
  index("agent_tasks_status_idx").on(table.status),
  index("agent_tasks_created_at_idx").on(table.createdAt),
]);

// Background Agent Runs (tracking status of automated agents)
export const agentRuns = pgTable("agent_runs", {
  id: serial("id").primaryKey(),
  agentName: text("agent_name").notNull().unique(), // lead_nurturer, campaign_optimizer, finance_agent, sequence_processor, alerting_service, digest_service
  status: text("status").notNull().default("idle"), // idle, running, completed, failed
  lastRunAt: timestamp("last_run_at"),
  nextRunAt: timestamp("next_run_at"),
  processedCount: integer("processed_count").default(0),
  errorCount: integer("error_count").default(0),
  lastError: text("last_error"),
  metadata: jsonb("metadata").$type<Record<string, any>>(),
});

// Agent Memory - stores learned patterns, facts, and preferences
export const agentMemory = pgTable("agent_memory", {
  id: serial("id").primaryKey(),
  organizationId: integer("organization_id").references(() => organizations.id).notNull(),
  agentType: text("agent_type").notNull(), // research, deals, communications, operations
  memoryType: text("memory_type").notNull(), // fact, preference, success_pattern, failure_pattern
  key: text("key").notNull(), // unique identifier for the memory
  value: jsonb("value").$type<Record<string, any>>().notNull(), // the actual memory data
  confidence: numeric("confidence").default("0.5"), // 0-1 confidence score
  usageCount: integer("usage_count").default(0), // how often this memory has been used
  lastUsedAt: timestamp("last_used_at"),
  createdAt: timestamp("created_at").defaultNow(),
});

export const insertAgentMemorySchema = createInsertSchema(agentMemory).omit({
  id: true,
  createdAt: true,
  usageCount: true,
  lastUsedAt: true,
});
export type InsertAgentMemory = z.infer<typeof insertAgentMemorySchema>;
export type AgentMemory = typeof agentMemory.$inferSelect;

// Agent Feedback - user ratings and feedback on agent task outputs
export const agentFeedback = pgTable("agent_feedback", {
  id: serial("id").primaryKey(),
  organizationId: integer("organization_id").references(() => organizations.id).notNull(),
  agentTaskId: integer("agent_task_id").references(() => agentTasks.id).notNull(),
  userId: text("user_id").notNull(), // Replit user ID
  rating: integer("rating").notNull(), // 1-5 star rating
  helpful: boolean("helpful").notNull(), // was the output helpful?
  feedback: text("feedback"), // optional text feedback
  createdAt: timestamp("created_at").defaultNow(),
});

export const insertAgentFeedbackSchema = createInsertSchema(agentFeedback).omit({
  id: true,
  createdAt: true,
});
export type InsertAgentFeedback = z.infer<typeof insertAgentFeedbackSchema>;
export type AgentFeedback = typeof agentFeedback.$inferSelect;

// ============================================
// MULTI-AGENT ORCHESTRATION
// ============================================

// Agent Sessions - Multi-agent collaboration sessions
export const agentSessions = pgTable("agent_sessions", {
  id: serial("id").primaryKey(),
  organizationId: integer("organization_id").references(() => organizations.id).notNull(),
  name: text("name").notNull(),
  sessionType: text("session_type").notNull(), // due_diligence_pod, acquisition_research, deal_analysis, etc.
  status: text("status").notNull().default("active"), // active, completed, failed, cancelled
  
  // Shared context that all agents in this session can access
  sharedContext: jsonb("shared_context").$type<{
    targetEntity?: { type: string; id: number };
    inputs?: Record<string, any>;
    intermediateResults?: Record<string, any>;
    decisions?: Array<{ agentType: string; decision: string; reasoning: string; timestamp: string }>;
  }>().default({}),
  
  // Session configuration
  config: jsonb("config").$type<{
    maxSteps?: number;
    timeout?: number;
    requireHumanApproval?: string[];
    participatingAgents?: string[];
  }>(),
  
  // Tracking
  initiatedBy: text("initiated_by"), // user ID or 'system'
  completedAt: timestamp("completed_at"),
  createdAt: timestamp("created_at").defaultNow(),
});

export const insertAgentSessionSchema = createInsertSchema(agentSessions).omit({
  id: true,
  createdAt: true,
  completedAt: true,
});
export type InsertAgentSession = z.infer<typeof insertAgentSessionSchema>;
export type AgentSession = typeof agentSessions.$inferSelect;

// Agent Session Steps - Steps within a multi-agent session
export const agentSessionSteps = pgTable("agent_session_steps", {
  id: serial("id").primaryKey(),
  sessionId: integer("session_id").references(() => agentSessions.id).notNull(),
  organizationId: integer("organization_id").references(() => organizations.id).notNull(),
  
  stepNumber: integer("step_number").notNull(),
  agentType: text("agent_type").notNull(),
  skillUsed: text("skill_used"),
  
  status: text("status").notNull().default("pending"), // pending, running, completed, failed, skipped
  input: jsonb("input"),
  output: jsonb("output"),
  error: text("error"),
  
  // Execution tracking
  startedAt: timestamp("started_at"),
  completedAt: timestamp("completed_at"),
  executionTimeMs: integer("execution_time_ms"),
  
  // Dependencies
  dependsOnSteps: integer("depends_on_steps").array(),
  
  createdAt: timestamp("created_at").defaultNow(),
});

export const insertAgentSessionStepSchema = createInsertSchema(agentSessionSteps).omit({
  id: true,
  createdAt: true,
  startedAt: true,
  completedAt: true,
  executionTimeMs: true,
});
export type InsertAgentSessionStep = z.infer<typeof insertAgentSessionStepSchema>;
export type AgentSessionStep = typeof agentSessionSteps.$inferSelect;

// Event Subscriptions - Agent event subscriptions
export const eventSubscriptions = pgTable("event_subscriptions", {
  id: serial("id").primaryKey(),
  organizationId: integer("organization_id").references(() => organizations.id).notNull(),
  
  subscriberType: text("subscriber_type").notNull(), // agent, workflow, webhook
  subscriberId: text("subscriber_id").notNull(), // agent type or workflow ID
  
  eventType: text("event_type").notNull(), // property_value_change, lead_created, deadline_approaching, market_shift, etc.
  eventFilter: jsonb("event_filter").$type<{
    entityType?: string;
    entityId?: number;
    conditions?: Record<string, any>;
  }>(),
  
  isActive: boolean("is_active").notNull().default(true),
  lastTriggeredAt: timestamp("last_triggered_at"),
  triggerCount: integer("trigger_count").default(0),
  
  createdAt: timestamp("created_at").defaultNow(),
});

export const insertEventSubscriptionSchema = createInsertSchema(eventSubscriptions).omit({
  id: true,
  createdAt: true,
  lastTriggeredAt: true,
  triggerCount: true,
});
export type InsertEventSubscription = z.infer<typeof insertEventSubscriptionSchema>;
export type EventSubscription = typeof eventSubscriptions.$inferSelect;

// Agent Events - Event log for agent system
export const agentEvents = pgTable("agent_events", {
  id: serial("id").primaryKey(),
  organizationId: integer("organization_id").references(() => organizations.id).notNull(),
  
  eventType: text("event_type").notNull(),
  eventSource: text("event_source").notNull(), // system, user, agent, external
  
  payload: jsonb("payload").$type<Record<string, any>>().notNull(),
  
  // Related entities
  relatedEntityType: text("related_entity_type"), // lead, property, deal, etc.
  relatedEntityId: integer("related_entity_id"),
  
  processedAt: timestamp("processed_at"),
  createdAt: timestamp("created_at").defaultNow(),
});

export const insertAgentEventSchema = createInsertSchema(agentEvents).omit({
  id: true,
  createdAt: true,
  processedAt: true,
});
export type InsertAgentEvent = z.infer<typeof insertAgentEventSchema>;
export type AgentEvent = typeof agentEvents.$inferSelect;

// Outcome Telemetry - Track outcomes for AI learning
export const outcomeTelemetry = pgTable("outcome_telemetry", {
  id: serial("id").primaryKey(),
  organizationId: integer("organization_id").references(() => organizations.id).notNull(),
  
  outcomeType: text("outcome_type").notNull(), // deal_won, deal_lost, lead_converted, offer_accepted, etc.
  
  // What happened
  outcome: jsonb("outcome").$type<{
    success: boolean;
    value?: number;
    details?: Record<string, any>;
  }>().notNull(),
  
  // What led to this outcome (for learning)
  contributingFactors: jsonb("contributing_factors").$type<{
    agentActions?: Array<{ agentType: string; action: string; timestamp: string }>;
    messagesSent?: number;
    offerAmount?: number;
    responseTime?: number;
    sequenceUsed?: string;
    marketConditions?: Record<string, any>;
  }>(),
  
  // Related entities
  relatedLeadId: integer("related_lead_id").references(() => leads.id),
  relatedPropertyId: integer("related_property_id").references(() => properties.id),
  relatedDealId: integer("related_deal_id").references(() => deals.id),
  
  createdAt: timestamp("created_at").defaultNow(),
});

export const insertOutcomeTelemetrySchema = createInsertSchema(outcomeTelemetry).omit({
  id: true,
  createdAt: true,
});
export type InsertOutcomeTelemetry = z.infer<typeof insertOutcomeTelemetrySchema>;
export type OutcomeTelemetry = typeof outcomeTelemetry.$inferSelect;

// Conversations (for buyer communication agent)
export const conversations = pgTable("conversations", {
  id: serial("id").primaryKey(),
  organizationId: integer("organization_id").references(() => organizations.id).notNull(),
  leadId: integer("lead_id").references(() => leads.id).notNull(),
  propertyId: integer("property_id").references(() => properties.id),
  
  channel: text("channel").notNull(), // email, sms, facebook, whatsapp
  externalId: text("external_id"), // External thread/conversation ID
  
  status: text("status").notNull().default("active"), // active, closed, escalated
  assignedAgentId: integer("assigned_agent_id").references(() => agentConfigs.id),
  assignedHumanId: integer("assigned_human_id").references(() => teamMembers.id),
  
  lastMessageAt: timestamp("last_message_at"),
  createdAt: timestamp("created_at").defaultNow(),
});

// Messages within conversations
export const messages = pgTable("messages", {
  id: serial("id").primaryKey(),
  conversationId: integer("conversation_id").references(() => conversations.id, { onDelete: "cascade" }).notNull(),
  organizationId: integer("organization_id").references(() => organizations.id).notNull(),

  direction: text("direction").notNull(), // inbound, outbound
  sender: text("sender").notNull(), // lead, agent, human
  content: text("content").notNull(),

  // For AI-generated messages
  generatedByAgent: boolean("generated_by_agent").default(false),
  agentTaskId: integer("agent_task_id").references(() => agentTasks.id),

  // Delivery status
  status: text("status").notNull().default("sent"), // pending, sent, delivered, read, failed
  externalId: text("external_id"),

  metadata: jsonb("metadata"),
  createdAt: timestamp("created_at").defaultNow(),
}, (table) => [
  // Webhook-replay defense (Hessam §2.2 + §2.4): a replayed Twilio webhook
  // would otherwise insert duplicate rows for the same MessageSid and
  // double-fire downstream side effects. Partial unique index because
  // outbound messages may not have an externalId at insert time.
  // The migration (0033_twilio_messagesid_unique.sql) creates the index
  // CONCURRENTLY with the same WHERE clause.
  uniqueIndex("messages_external_id_unique")
    .on(table.externalId)
    .where(sql`${table.externalId} IS NOT NULL`),
  // P1-15 (Phase 3 Week 7-8) — thread reads always filter org → conversation
  // and order by createdAt DESC. Migration: 0045_index_audit.sql.
  index("messages_org_conversation_created_idx").on(
    table.organizationId,
    table.conversationId,
    table.createdAt,
  ),
]);

// ACTIVITY LOG & AUDIT → shared/schema/ops-workflow.ts (DEFECT-0048)

// TCPA / CAN-SPAM — EVIDENCE-GRADE CONSENT EVENTS → shared/schema/comms-email.ts (DEFECT-0048)

// ============================================
// USAGE & BILLING
// ============================================

export const usageEvents = pgTable("usage_events", {
  id: serial("id").primaryKey(),
  organizationId: integer("organization_id").references(() => organizations.id).notNull(),
  
  eventType: text("event_type").notNull(), // ai_request, sms_sent, email_sent, etc.
  quantity: integer("quantity").notNull().default(1),
  
  metadata: jsonb("metadata"),
  createdAt: timestamp("created_at").defaultNow(),
});

// Usage Records - tracks billable actions
export const usageRecords = pgTable("usage_records", {
  id: serial("id").primaryKey(),
  organizationId: integer("organization_id").references(() => organizations.id).notNull(),
  actionType: text("action_type").notNull(), // email_sent, sms_sent, ai_chat, ai_image, pdf_generated, comps_query, direct_mail
  quantity: integer("quantity").notNull().default(1),
  unitCostCents: integer("unit_cost_cents").notNull(), // cost per unit in cents
  totalCostCents: integer("total_cost_cents").notNull(), // quantity * unitCostCents
  metadata: jsonb("metadata").$type<{
    campaignId?: number;
    recipientEmail?: string;
    recipientPhone?: string;
    documentType?: string;
    aiModel?: string;
    propertyId?: number;
    [key: string]: unknown;
  }>(),
  billingMonth: text("billing_month").notNull(), // Format: "2025-01"
  createdAt: timestamp("created_at").defaultNow(),
});

// Credit Transactions - tracks credit purchases/debits
export const creditTransactions = pgTable("credit_transactions", {
  id: serial("id").primaryKey(),
  organizationId: integer("organization_id").references(() => organizations.id, { onDelete: "cascade" }).notNull(),
  type: text("type").notNull(), // purchase, debit, refund, bonus, monthly_allowance
  amountCents: integer("amount_cents").notNull(), // positive for credits, negative for debits
  balanceAfterCents: integer("balance_after_cents").notNull(),
  description: text("description").notNull(),
  stripePaymentIntentId: text("stripe_payment_intent_id"), // for purchases
  stripeCheckoutSessionId: text("stripe_checkout_session_id"),
  // Populated only for allowance-type transactions (e.g. "2025-01").
  // Used with unique index to prevent double-granting via ON CONFLICT DO NOTHING (DEFECT-0007).
  allowanceMonth: text("allowance_month"),
  metadata: jsonb("metadata").$type<{
    creditPackId?: string;
    usageRecordIds?: number[];
    [key: string]: unknown;
  }>(),
  createdAt: timestamp("created_at").defaultNow(),
}, (table) => [
  // Prevents double-granting monthly allowances under concurrent execution (DEFECT-0007)
  uniqueIndex("credit_txn_allowance_month_org_uniq").on(table.organizationId, table.allowanceMonth),
  // A purchase is refunded at most ONCE by the apply_refund hand: its
  // 'purchase_refund' row (the credits taken back) is the claim, and a second
  // claim on the same payment fails here under any concurrency (migration 0264).
  uniqueIndex("credit_txn_purchase_refund_pi_uniq")
    .on(table.stripePaymentIntentId)
    .where(sql`type = 'purchase_refund'`),
  // A mail-credit recharge checkout grants AT MOST ONCE: its
  // 'mail_credit_recharge' row is the claim, keyed on the Stripe checkout
  // session, so a webhook replay — or a second event for the same session —
  // cannot grant again under any concurrency (migration 0268).
  uniqueIndex("credit_txn_mail_recharge_session_uniq")
    .on(table.stripeCheckoutSessionId)
    .where(sql`type = 'mail_credit_recharge'`),
]);

// Lens 3 (Pricing Coherence) — cache of the per-org current-month pool
// balance for fast hard-wall checks. Source of truth is `financial_ledger`
// (category='opex_spent', feature in TRACKED_CATEGORIES); this table is a
// best-effort cache so rate gates don't aggregate the ledger every call.
export const orgCredits = pgTable("org_credits", {
  organizationId: integer("organization_id")
    .primaryKey()
    .references(() => organizations.id, { onDelete: "cascade" }),
  balanceCents: integer("balance_cents").notNull().default(0),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
});

// Usage Rates - configurable pricing per action type
export const usageRates = pgTable("usage_rates", {
  id: serial("id").primaryKey(),
  actionType: text("action_type").notNull().unique(), // email_sent, sms_sent, ai_chat, etc.
  displayName: text("display_name").notNull(),
  unitCostCents: integer("unit_cost_cents").notNull(), // cost per action in cents
  description: text("description"),
  isActive: boolean("is_active").notNull().default(true),
  updatedAt: timestamp("updated_at").defaultNow(),
});

// ============================================
// AI COMMAND CENTER
// ============================================

// AI Agent Profiles - predefined specialist agents
export const aiAgentProfiles = pgTable("ai_agent_profiles", {
  id: serial("id").primaryKey(),
  name: text("name").notNull(), // "Alex", "Uma", "Maya", etc.
  role: text("role").notNull(), // "acquisitions", "underwriting", "marketing", "research", "documents"
  displayName: text("display_name").notNull(), // "Acquisitions Specialist"
  description: text("description").notNull(),
  systemPrompt: text("system_prompt").notNull(),
  capabilities: text("capabilities").array().notNull(), // ["analyze_leads", "score_opportunities"]
  icon: text("icon").notNull(), // lucide icon name
  isActive: boolean("is_active").default(true),
});

// AI Tool Definitions - available tools for agents
export const aiToolDefinitions = pgTable("ai_tool_definitions", {
  id: serial("id").primaryKey(),
  name: text("name").notNull().unique(), // "get_leads", "create_note"
  displayName: text("display_name").notNull(),
  description: text("description").notNull(),
  category: text("category").notNull(), // "crm", "finance", "marketing", "research"
  parameters: jsonb("parameters").notNull(), // JSON schema for parameters
  requiresApproval: boolean("requires_approval").default(false), // high-risk actions
  agentRoles: text("agent_roles").array(), // which agents can use this tool
});

// AI Execution Runs - tracks agent task executions
export const aiExecutionRuns = pgTable("ai_execution_runs", {
  id: serial("id").primaryKey(),
  organizationId: integer("organization_id").notNull(),
  conversationId: integer("conversation_id"),
  agentRole: text("agent_role").notNull(),
  status: text("status").notNull().default("pending"), // pending, running, completed, failed, requires_approval
  input: jsonb("input").notNull(),
  output: jsonb("output"),
  toolCalls: jsonb("tool_calls"), // array of tool calls made
  startedAt: timestamp("started_at").defaultNow(),
  completedAt: timestamp("completed_at"),
  error: text("error"),
});

// AI Memory/Context - stores important facts and preferences
export const aiMemory = pgTable("ai_memory", {
  id: serial("id").primaryKey(),
  organizationId: integer("organization_id").notNull(),
  memoryType: text("memory_type").notNull(), // "fact", "preference", "procedure"
  content: text("content").notNull(),
  source: text("source"), // where this memory came from
  createdAt: timestamp("created_at").defaultNow(),
  expiresAt: timestamp("expires_at"),
});

// AI Conversations - chat history with AI agents
// PAX CONNECTORS — per-org connector instances → shared/schema/autonomy-ops.ts (DEFECT-0048)

// PAX SCHEDULED TASK RUN HISTORY → shared/schema/autonomy-ops.ts (DEFECT-0048)

// ============================================
// PAX NUDGES — proactive ambient intelligence cards
// ============================================
export const paxNudges = pgTable("pax_nudges", {
  id: serial("id").primaryKey(),
  organizationId: integer("organization_id").notNull(),
  userId: text("user_id"), // null = org-wide nudge
  content: text("content").notNull(), // Human-readable insight
  category: text("category").notNull(), // "stale_leads" | "stuck_deal" | "streak" | "task_due" | "opportunity"
  entityType: text("entity_type"), // "lead" | "property" | "deal" | null
  entityId: integer("entity_id"),
  priority: integer("priority").notNull().default(5), // 1 (high) – 10 (low)
  actionPrompt: text("action_prompt"), // Auto-send this to Pax when user clicks the nudge
  dismissedAt: timestamp("dismissed_at"),
  snoozedUntil: timestamp("snoozed_until"),
  snoozeCount: integer("snooze_count").default(0),
  actionedAt: timestamp("actioned_at"),    // when user clicked through (for tracking)
  actionType: text("action_type"),          // "dismissed" | "snoozed" | "actioned"
  createdAt: timestamp("created_at").defaultNow(),
}, (t) => [
  index("pax_nudges_org_idx").on(t.organizationId),
  index("pax_nudges_active_idx").on(t.organizationId, t.dismissedAt),
]);
export type PaxNudge = typeof paxNudges.$inferSelect;

// 2026-06-10 (T0-6, elevation blueprint): server-persisted Pax send drafts.
// The witnessed-send loop previously trusted the CLIENT to re-supply
// subject/message on approve-and-send, so the approval wasn't bound to the
// draft Pax actually wrote, and a double-tap sent twice. The draft now lives
// here from the moment it's generated; approval references draftId + a
// content hash of exactly this row, and the pending→sent transition is the
// idempotency claim (second tap finds status='sent' and returns the first
// result instead of re-sending).
export const paxDrafts = pgTable("pax_drafts", {
  id: serial("id").primaryKey(),
  organizationId: integer("organization_id").notNull(),
  leadId: integer("lead_id").notNull(),
  channel: text("channel").notNull().default("email"), // "email" | "sms"
  toAddress: text("to_address").notNull(),
  subject: text("subject").notNull().default(""),
  message: text("message").notNull(),
  contentHash: text("content_hash").notNull(), // sha256(subject + "\n" + message)
  status: text("status").notNull().default("pending"), // "pending" | "sent"
  sentAt: timestamp("sent_at"),
  sentMessageId: text("sent_message_id"),
  createdAt: timestamp("created_at").defaultNow(),
}, (t) => [
  index("pax_drafts_org_idx").on(t.organizationId),
  index("pax_drafts_lookup_idx").on(t.organizationId, t.leadId, t.channel, t.status),
]);
export type PaxDraft = typeof paxDrafts.$inferSelect;

// 2026-06-10 (Tier 1A, elevation blueprint): the structural approval kernel.
// Every approval-required tool invocation that arrives WITHOUT the trusted
// server-side approval option freezes here as a pending_actions row — tool
// name + frozen args + a sha256 content hash of the canonicalized args — and
// returns a pending artifact instead of executing. The approve endpoint
// executes THAT row (re-verifying the hash) and nothing else. Witnessed-send
// becomes unbypassable by construction: there is no code path from a model
// tool call to a live send that does not pass through a human tap on a
// frozen, hash-verified row.
export const pendingActions = pgTable("pending_actions", {
  id: serial("id").primaryKey(),
  organizationId: integer("organization_id").notNull(),
  toolName: text("tool_name").notNull(),
  // Frozen at proposal time. The approve path executes EXACTLY these args —
  // client-supplied content never touches the execution.
  args: jsonb("args").notNull().$type<Record<string, unknown>>(),
  contentHash: text("content_hash").notNull(), // sha256(toolName + "\n" + canonicalized args)
  // "pending" | "approved" | "executed" | "expired" | "rejected" |
  // "execution_unknown". The last one is written ONLY by the stale-claim
  // sweep — see approvalKernel.sweepExpiredPendingActions.
  status: text("status").notNull().default("pending"),
  expiresAt: timestamp("expires_at").notNull(),
  createdByUserId: text("created_by_user_id"),
  approvedByUserId: text("approved_by_user_id"),
  // When the pending→approved claim was taken. Set by the claim, cleared when
  // the claim is released, and read by the stale-claim sweep: an `approved`
  // row with no `executed_at` and a claim older than the window is one whose
  // process died between claiming and finishing, and nothing else in the
  // system would ever look at it again (2026-09-04 review).
  claimedAt: timestamp("claimed_at"),
  executedAt: timestamp("executed_at"),
  resultSummary: jsonb("result_summary").$type<Record<string, unknown>>(),
  // Migration 0250 (customer autonomy clarity program): where the ask came
  // from and why. `origin` is the lane (PAX_ASK_ORIGINS), `source_ref` the
  // record it was about, `reason` Pax's own explanation — rendered verbatim
  // under "Pax's explanation" on the ask card, never as a number. All three
  // nullable: rows written before 0250 carry none, and the kernel writers
  // that populate them land in wave 1 (executeTool / executeSupportTool /
  // the borrower ladder / the revise route).
  origin: text("origin").$type<PaxAskOrigin>(),
  sourceRef: jsonb("source_ref").$type<PaxAskSourceRef>(),
  reason: text("reason"),
  createdAt: timestamp("created_at").defaultNow(),
}, (t) => [
  index("pending_actions_org_status_idx").on(t.organizationId, t.status),
  index("pending_actions_org_dedupe_idx").on(t.organizationId, t.toolName, t.contentHash, t.status),
]);
export type PendingAction = typeof pendingActions.$inferSelect;

// Append-only audit of every send executed through the approval kernel.
// INSERT-only by contract — no UPDATE path exists anywhere in the codebase
// (replacing the mutable agent_memory JSON blob as the send audit).
export const paxSends = pgTable("pax_sends", {
  id: serial("id").primaryKey(),
  organizationId: integer("organization_id").notNull(),
  pendingActionId: integer("pending_action_id").notNull(),
  toolName: text("tool_name").notNull(),
  channel: text("channel").notNull(), // "email" | "sms" | "slack" | "stripe" | "other"
  recipientRef: text("recipient_ref"), // email / phone / "lead:<id>" / channel name — best-effort, never PII beyond what the org already holds
  contentHash: text("content_hash").notNull(),
  sentAt: timestamp("sent_at").defaultNow(),
}, (t) => [
  index("pax_sends_org_sent_idx").on(t.organizationId, t.sentAt),
  index("pax_sends_org_action_idx").on(t.organizationId, t.pendingActionId),
]);
export type PaxSend = typeof paxSends.$inferSelect;

// proof_receipts — the persisted, hash-chained ProofReceipt log (Foundry move
// #3 persistence). Every witnessed governed action seals one row: what + for
// whom (scope) + who approved + under which constitution + the Art.50
// disclosure. `receipt_hash` is the per-row integrity seal; `prev_receipt_hash`
// links each row to the previous one in the same scope chain (tamper-evident
// ordering). Append-only by contract (no UPDATE path), mirroring pax_sends.
export const proofReceipts = pgTable("proof_receipts", {
  id: serial("id").primaryKey(),
  organizationId: integer("organization_id"), // null = platform scope (AcreOS itself)
  scope: text("scope").notNull(), // "platform" | "org:N"
  actionKind: text("action_kind").notNull(),
  payloadHash: text("payload_hash").notNull(),
  accountableHumanId: text("accountable_human_id").notNull(),
  constitutionVersion: text("constitution_version").notNull(),
  constitutionVersionHash: text("constitution_version_hash").notNull(),
  gateResults: jsonb("gate_results"),
  evalScore: doublePrecision("eval_score"),
  costUsd: doublePrecision("cost_usd"),
  autonomyLevel: text("autonomy_level"),
  situationHash: text("situation_hash"),
  // Frontier #4 — receipt schema version (1 = legacy, 2 = prediction-sealed).
  // Stored so rowToReceipt reconstructs the exact body shape the hash sealed.
  receiptVersion: integer("receipt_version").notNull().default(1),
  // Frontier #4 — the brain's sealed forecast at issuance (SealedPrediction);
  // null when the brain abstained. Sealed into receiptHash on v2 receipts.
  prediction: jsonb("prediction"),
  // Frontier #4 — the replay anchor: sha256 of the full decision inputs.
  inputsHash: text("inputs_hash"),
  // Frontier #4 — what the realized outcome delta is attributed to (CauseAllocation).
  causeAllocation: jsonb("cause_allocation"),
  disclosure: text("disclosure").notNull(),
  // ISO string (not a timestamp) so the sealed receiptHash round-trips
  // byte-for-byte — a timestamp's tz/precision drift would break verification.
  issuedAt: text("issued_at").notNull(),
  prevReceiptHash: text("prev_receipt_hash"),
  receiptHash: text("receipt_hash").notNull(),
  createdAt: timestamp("created_at").defaultNow(),
}, (t) => [
  index("proof_receipts_scope_id_idx").on(t.scope, t.id),
  index("proof_receipts_org_issued_idx").on(t.organizationId, t.issuedAt),
  index("proof_receipts_hash_idx").on(t.receiptHash),
]);
export type ProofReceiptRow = typeof proofReceipts.$inferSelect;

// 2026-06-10 (Tier 1E, elevation blueprint): backup restore-verification
// ledger. A backup that has never been restored is a hope, not a backup. The
// weekly backup_restore_verify job (server/jobs/backupRestoreVerify.ts)
// restores the latest S3 pg_dump into a scratch database, asserts crown-jewel
// row-count parity vs production within tolerance, drops the scratch DB, and
// writes one row here — the durable proof the deadman/founder surfaces can
// read to answer "when did a restore last actually work?".
export const backupVerified = pgTable("backup_verified", {
  id: serial("id").primaryKey(),
  backupKey: text("backup_key").notNull(), // s3 object key of the dump verified
  backupSizeBytes: bigint("backup_size_bytes", { mode: "number" }),
  status: text("status").notNull(), // "verified" | "failed" | "skipped_config"
  tablesChecked: jsonb("tables_checked"), // manifest basis: [{ table, expected, restored, ok, note }]; live basis (pre-manifest backups): [{ table, prodCount, scratchCount, driftPct, ok }]
  maxDriftPct: real("max_drift_pct"),
  error: text("error"),
  durationMs: integer("duration_ms"),
  verifiedAt: timestamp("verified_at").defaultNow().notNull(),
}, (t) => [
  index("backup_verified_at_idx").on(t.verifiedAt),
]);
export type BackupVerified = typeof backupVerified.$inferSelect;

export const aiConversations = pgTable("ai_conversations", {
  id: serial("id").primaryKey(),
  organizationId: integer("organization_id").notNull(),
  userId: text("user_id").notNull(),
  title: text("title").notNull(),
  agentRole: text("agent_role").notNull().default("executive"),
  activeProjectId: integer("active_project_id"),
  contextSummary: text("context_summary"), // Auto-compaction summary of older messages
  // Founder Chat Phase A — Atlas thread scope discriminator. "customer" preserves
  // legacy Pax behavior; "founder" marks Atlas threads (the founder chat-spine).
  scope: text("scope").notNull().default("customer"),
  isDefault: boolean("is_default").notNull().default(false),
  threadTitle: text("thread_title"),
  pinnedMessageIds: integer("pinned_message_ids").array().notNull().default(sql`'{}'::integer[]`),
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
}, (table) => [
  // Exactly one isDefault=true row per (userId, scope='founder'). The partial
  // index makes the constraint a runtime invariant, not just a convention.
  uniqueIndex("ai_conversations_one_default_per_founder")
    .on(table.userId, table.scope)
    .where(sql`is_default = true AND scope = 'founder'`),
]);

// Founder Chat — pending destructive tool calls awaiting confirmation. The
// executor returns a confirmation_request artifact and persists the call here;
// when the founder confirms, the row is consumed (single-use) and the tool runs.
export const chatPendingToolCalls = pgTable("chat_pending_tool_calls", {
  id: text("id").primaryKey(),  // random 32-char hex (the confirmationRequestId)
  threadId: integer("thread_id").references(() => aiConversations.id, { onDelete: "cascade" }).notNull(),
  founderUserId: text("founder_user_id").notNull(),
  toolName: text("tool_name").notNull(),
  args: jsonb("args").notNull(),
  ctxSnapshot: jsonb("ctx_snapshot").notNull(),  // FounderToolContext at time of request
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),  // 5 min from creation
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
}, (table) => [
  index("chat_pending_tool_calls_expires_idx").on(table.expiresAt),
  index("chat_pending_tool_calls_thread_idx").on(table.threadId),
]);

// Lens 13 / Kareem §2: persistent Tier-3 cooldown ledger. Replaces the
// in-memory Map in server/services/founder-chat/executor.ts that did not
// survive Fly restarts. One row per (user_id, tool_name); last_confirmed_at
// is overwritten on each successful Tier-3 execution.
export const chatToolCooldowns = pgTable("chat_tool_cooldowns", {
  userId: text("user_id").notNull(),
  toolName: text("tool_name").notNull(),
  lastConfirmedAt: timestamp("last_confirmed_at").defaultNow().notNull(),
}, (table) => [
  primaryKey({ columns: [table.userId, table.toolName] }),
  index("chat_tool_cooldowns_last_confirmed_idx").on(table.lastConfirmedAt),
]);

export type ChatToolCooldown = typeof chatToolCooldowns.$inferSelect;
export type InsertChatToolCooldown = typeof chatToolCooldowns.$inferInsert;

// Founder Chat — sealed paste requests for secret rotation (Phase G/H/I batch 2).
// One-time-use tokens minted by `fly_secret_set`. The chat client POSTs the
// secret value to /api/founder/chat/secret-paste/:id; the value NEVER enters
// the LLM context or any audit row in plaintext (only a SHA-256 fingerprint
// is stored on the audit row).
export const chatSecretPasteRequests = pgTable("chat_secret_paste_requests", {
  id: text("id").primaryKey(),  // random 32-char hex
  founderUserId: text("founder_user_id").notNull(),
  toolName: text("tool_name").notNull(),  // e.g. "fly_secret_set"
  keyName: text("key_name").notNull(),    // the secret NAME (never the value)
  threadId: integer("thread_id").references(() => aiConversations.id, { onDelete: "cascade" }),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),  // 5-min TTL
  consumedAt: timestamp("consumed_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
}, (table) => [
  index("chat_secret_paste_requests_expires_idx").on(table.expiresAt),
  index("chat_secret_paste_requests_founder_idx").on(table.founderUserId),
]);

export type ChatSecretPasteRequest = typeof chatSecretPasteRequests.$inferSelect;
export type InsertChatSecretPasteRequest = typeof chatSecretPasteRequests.$inferInsert;

// Founder Chat — background tasks (audits, long analyses, weekly letter gen).
// Outbox-backed; worker picks runnerKey + payload, runs, posts resultArtifact
// back to the thread as a chat message. parentTaskId allows sub-agent nesting
// (a parent Atlas turn can spawn an explore sub-agent whose own task tree
// nests under the parent).
export const founderChatBackgroundTasks: any = pgTable("founder_chat_background_tasks", {
  id: text("id").primaryKey(),  // random 32-char hex
  threadId: integer("thread_id").references(() => aiConversations.id, { onDelete: "cascade" }).notNull(),
  founderUserId: text("founder_user_id").notNull(),
  label: text("label").notNull(),  // human-readable, shown in background_task_card
  runnerKey: text("runner_key").notNull(),  // dispatches to a specific worker handler
  payload: jsonb("payload").notNull(),
  status: text("status").notNull().default("queued"),  // queued | running | complete | failed
  resultArtifact: jsonb("result_artifact"),
  error: text("error"),
  estimatedSeconds: integer("estimated_seconds"),
  parentTaskId: text("parent_task_id"),  // self-FK; null for top-level tasks
  startedAt: timestamp("started_at", { withTimezone: true }),
  completedAt: timestamp("completed_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
}, (table) => [
  index("founder_chat_bg_tasks_thread_idx").on(table.threadId),
  index("founder_chat_bg_tasks_status_idx").on(table.status),
  index("founder_chat_bg_tasks_parent_idx").on(table.parentTaskId),
]);

// AI Messages - individual messages in conversations
export const aiMessages = pgTable("ai_messages", {
  id: serial("id").primaryKey(),
  conversationId: integer("conversation_id").references(() => aiConversations.id, { onDelete: "cascade" }).notNull(),
  role: text("role").notNull(), // user, assistant, system
  content: text("content").notNull(),
  toolCalls: jsonb("tool_calls").$type<any[]>(),
  mentionedEntities: jsonb("mentioned_entities").$type<{ type: string; id: number; name: string; preview: string }[]>(),
  thinkingContent: text("thinking_content"),
  rating: integer("rating"), // 1 = thumbs up, -1 = thumbs down, null = no rating
  createdAt: timestamp("created_at").defaultNow(),
});

// ============================================
// AI VIRTUAL ASSISTANTS (Enhanced Agent System)
// ============================================

// VA Agent Registry - tracks each VA employee with their settings
export const vaAgents = pgTable("va_agents", {
  id: serial("id").primaryKey(),
  organizationId: integer("organization_id").references(() => organizations.id).notNull(),
  agentType: text("agent_type").notNull(), 
  // executive, sales, acquisitions, marketing, collections, research
  name: text("name").notNull(),
  avatar: text("avatar"), // URL or lucide icon name
  description: text("description"),
  
  // Status & Activity
  isEnabled: boolean("is_enabled").notNull().default(true),
  isActive: boolean("is_active").notNull().default(false), // currently processing something
  lastActiveAt: timestamp("last_active_at"),
  
  // Behavior Settings
  autonomyLevel: text("autonomy_level").notNull().default("supervised"),
  // full_auto: takes action without asking
  // supervised: proposes actions, waits for approval on important ones
  // manual: only acts when explicitly asked
  
  // Agent-specific configuration
  config: jsonb("config").$type<{
    systemPrompt?: string;
    workingHours?: { start: string; end: string; timezone: string };
    responseDelay?: number; // minutes to wait before auto-responding
    maxActionsPerDay?: number;
    notifyOnAction?: boolean;
    autoApproveCategories?: string[]; // action categories that don't need approval
    escalateToHuman?: string[]; // triggers that should escalate to human
    customInstructions?: string;
  }>(),
  
  // Performance metrics
  metrics: jsonb("metrics").$type<{
    totalActions: number;
    successfulActions: number;
    pendingApproval: number;
    lastDayActions: number;
  }>(),
  
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
});

// VA Action Queue - tracks all proposed and completed actions
export const vaActions = pgTable("va_actions", {
  id: serial("id").primaryKey(),
  organizationId: integer("organization_id").references(() => organizations.id).notNull(),
  agentId: integer("agent_id").references(() => vaAgents.id).notNull(),
  
  // Action details
  actionType: text("action_type").notNull(),
  // Common actions: send_email, send_sms, update_lead, create_offer, 
  // schedule_callback, propose_campaign, record_payment, send_reminder, etc.
  category: text("category").notNull(),
  // crm, marketing, finance, communication, research, admin
  
  title: text("title").notNull(),
  description: text("description"),
  
  // Status tracking
  status: text("status").notNull().default("proposed"),
  // proposed: waiting for approval
  // approved: ready to execute
  // executing: currently running
  // completed: successfully finished
  // failed: execution failed
  // rejected: user rejected the action
  // cancelled: cancelled before execution
  
  priority: integer("priority").notNull().default(5), // 1=urgent, 5=normal, 10=low
  
  // Action payload
  input: jsonb("input").notNull(), // parameters for the action
  output: jsonb("output"), // result of execution
  error: text("error"),
  
  // Related entities
  relatedLeadId: integer("related_lead_id").references(() => leads.id),
  relatedPropertyId: integer("related_property_id").references(() => properties.id),
  relatedNoteId: integer("related_note_id").references(() => notes.id),
  relatedCampaignId: integer("related_campaign_id").references(() => campaigns.id),
  
  // Approval tracking
  requiresApproval: boolean("requires_approval").notNull().default(true),
  approvedBy: text("approved_by"),
  approvedAt: timestamp("approved_at"),
  rejectionReason: text("rejection_reason"),
  
  // Timing
  scheduledFor: timestamp("scheduled_for"), // when to execute (for scheduled actions)
  executedAt: timestamp("executed_at"),
  executionTimeMs: integer("execution_time_ms"),
  
  // Context
  reasoning: text("reasoning"), // AI's explanation for why this action
  confidence: numeric("confidence"), // 0-100 confidence score
  
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
});

// VA Daily Briefings - generated summaries and insights
export const vaBriefings = pgTable("va_briefings", {
  id: serial("id").primaryKey(),
  organizationId: integer("organization_id").references(() => organizations.id).notNull(),
  
  briefingType: text("briefing_type").notNull(), // daily, weekly, monthly, alert
  title: text("title").notNull(),
  summary: text("summary").notNull(),
  
  // Sections of the briefing
  sections: jsonb("sections").$type<{
    title: string;
    content: string;
    priority: number;
    actionItems?: { text: string; actionId?: number }[];
  }[]>(),
  
  // Key metrics snapshot
  metrics: jsonb("metrics").$type<{
    newLeads: number;
    activeDeals: number;
    paymentsReceived: number;
    overduePayments: number;
    pendingActions: number;
    campaignsActive: number;
  }>(),
  
  // Recommended actions
  recommendations: jsonb("recommendations").$type<{
    text: string;
    priority: number;
    agentType: string;
    actionType?: string;
  }[]>(),
  
  readAt: timestamp("read_at"),
  createdAt: timestamp("created_at").defaultNow(),
});

// VA Calendar Events - scheduled tasks and reminders
export const vaCalendarEvents = pgTable("va_calendar_events", {
  id: serial("id").primaryKey(),
  organizationId: integer("organization_id").references(() => organizations.id).notNull(),
  agentId: integer("agent_id").references(() => vaAgents.id),
  
  eventType: text("event_type").notNull(),
  // callback, follow_up, campaign_launch, payment_due, task_deadline, review_needed
  
  title: text("title").notNull(),
  description: text("description"),
  
  // Timing
  startTime: timestamp("start_time").notNull(),
  endTime: timestamp("end_time"),
  allDay: boolean("all_day").default(false),
  
  // Recurrence
  recurring: boolean("recurring").default(false),
  recurrenceRule: text("recurrence_rule"), // iCal RRULE format
  
  // Related entities
  relatedLeadId: integer("related_lead_id").references(() => leads.id),
  relatedPropertyId: integer("related_property_id").references(() => properties.id),
  relatedActionId: integer("related_action_id").references(() => vaActions.id),
  
  // Status
  status: text("status").notNull().default("scheduled"),
  // scheduled, completed, cancelled, rescheduled
  completedAt: timestamp("completed_at"),
  
  // Notifications
  reminderMinutes: integer("reminder_minutes").default(30),
  reminded: boolean("reminded").default(false),
  
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
});

// VA Templates - reusable templates for common actions
export const vaTemplates = pgTable("va_templates", {
  id: serial("id").primaryKey(),
  organizationId: integer("organization_id").references(() => organizations.id).notNull(),
  
  name: text("name").notNull(),
  category: text("category").notNull(), // email, sms, offer, campaign, document
  agentTypes: text("agent_types").array(), // which agents can use this template
  
  subject: text("subject"), // for emails
  content: text("content").notNull(),
  
  // Variables that can be substituted
  variables: jsonb("variables").$type<{
    name: string;
    description: string;
    defaultValue?: string;
  }[]>(),
  
  isActive: boolean("is_active").default(true),
  usageCount: integer("usage_count").default(0),
  
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
});

// VA REPLACEMENT ENGINE (Dirt Rich 2 Methodology) → shared/schema/ops-workflow.ts (DEFECT-0048)

// ============================================
// RELATIONS
// ============================================

export const organizationsRelations = relations(organizations, ({ many }) => ({
  teamMembers: many(teamMembers),
  leads: many(leads),
  properties: many(properties),
  notes: many(notes),
  campaigns: many(campaigns),
  // Lavender §1 / Hilda §2 — accounting foundation
  chartOfAccounts: many(chartOfAccounts),
  ledgerEntries: many(accountLedgerEntries),
}));

export const propertiesRelations = relations(properties, ({ one, many }) => ({
  organization: one(organizations, {
    fields: [properties.organizationId],
    references: [organizations.id],
  }),
  seller: one(leads, {
    fields: [properties.sellerId],
    references: [leads.id],
  }),
  notes: many(notes),
  deals: many(deals),
}));

export const notesRelations = relations(notes, ({ one, many }) => ({
  organization: one(organizations, {
    fields: [notes.organizationId],
    references: [organizations.id],
  }),
  property: one(properties, {
    fields: [notes.propertyId],
    references: [properties.id],
  }),
  borrower: one(leads, {
    fields: [notes.borrowerId],
    references: [leads.id],
  }),
  payments: many(payments),
}));

export const paymentsRelations = relations(payments, ({ one }) => ({
  note: one(notes, {
    fields: [payments.noteId],
    references: [notes.id],
  }),
}));

export const leadsRelations = relations(leads, ({ one, many }) => ({
  organization: one(organizations, {
    fields: [leads.organizationId],
    references: [organizations.id],
  }),
  activities: many(leadActivities),
  conversations: many(conversations),
}));

// ============================================
// INSERT SCHEMAS
// ============================================

export const insertOrganizationSchema = createInsertSchema(organizations).omit({ 
  id: true, createdAt: true, updatedAt: true 
});
export const insertTeamMemberSchema = createInsertSchema(teamMembers).omit({ 
  id: true, invitedAt: true, joinedAt: true 
});
// F-D34 (2026-05-21): every insert schema below omits `organizationId` so the
// safe pattern (server-side injection via `{ ...body, organizationId: org.id }`)
// is enforced by the schema, not just convention. A misbehaving caller can no
// longer mass-assign organizationId in the request body to write into another
// org's data.
export const insertLeadSchema = createInsertSchema(leads).omit({
  id: true, createdAt: true, updatedAt: true, lastScoreAt: true,
  organizationId: true,
  // phoneNormalized (migration 0051) is declared generatedAlwaysAs, so
  // createInsertSchema already leaves it out; naming it here is now an
  // unknown key. tests/unit/phoneNormalizedMatchesMigration.test.ts pins that
  // the insert schema has no such field.
  // W5b: the outreach language has ONE writer (PATCH
  // /api/leads/:id/outreach-language), which records who chose it. A generic
  // lead create/update or an import could otherwise set it from any field —
  // including a list vendor's surname-derived "language" column.
  outreachLanguage: true,
  outreachLanguageSource: true,
  outreachLanguageSetAt: true,
  // Their own request, so no lead form, import or bulk edit sets or clears it.
  mailOptOutDate: true,
}).extend({
  // F-D23: drizzle-zod treats text columns as bare z.string() — invalid
  // emails like "not-an-email" sailed through to the DB. Tighten to email
  // format (still optional since the column is nullable for callers who
  // only have a phone or just a parcel-owner name). An untouched form field
  // arrives as "" — that's an absent email, not an invalid one (WS1,
  // 2026-07-07): coerce to null instead of 422ing the whole lead.
  email: z.preprocess(
    (v) => (typeof v === "string" && v.trim() === "" ? null : v),
    z.string().email().optional().nullable(),
  ),
});
export const insertLeadActivitySchema = createInsertSchema(leadActivities).omit({
  id: true, createdAt: true,
});
export const insertPropertySchema = createInsertSchema(properties).omit({
  id: true, createdAt: true, updatedAt: true, organizationId: true,
});
export const insertDealSchema = createInsertSchema(deals).omit({
  id: true, createdAt: true, updatedAt: true, organizationId: true,
});
export const insertNoteSchema = createInsertSchema(notes).omit({ 
  id: true, createdAt: true, updatedAt: true 
});
export const insertPaymentSchema = createInsertSchema(payments).omit({ 
  id: true, createdAt: true 
});
export const insertCampaignSchema = createInsertSchema(campaigns).omit({ 
  id: true, createdAt: true, updatedAt: true 
});
export const insertAgentConfigSchema = createInsertSchema(agentConfigs).omit({ 
  id: true, createdAt: true, updatedAt: true 
});
export const insertAgentTaskSchema = createInsertSchema(agentTasks).omit({ 
  id: true, createdAt: true, startedAt: true, completedAt: true 
});
export const insertAgentRunSchema = createInsertSchema(agentRuns).omit({ 
  id: true 
});
export const insertConversationSchema = createInsertSchema(conversations).omit({ 
  id: true, createdAt: true 
});
export const insertMessageSchema = createInsertSchema(messages).omit({ 
  id: true, createdAt: true 
});

// Usage Metering & Credits
export const insertUsageRecordSchema = createInsertSchema(usageRecords).omit({ 
  id: true, createdAt: true 
});
export const insertCreditTransactionSchema = createInsertSchema(creditTransactions).omit({ 
  id: true, createdAt: true 
});
export const insertUsageRateSchema = createInsertSchema(usageRates).omit({ 
  id: true, updatedAt: true 
});

// AI Command Center
export const insertAiAgentProfileSchema = createInsertSchema(aiAgentProfiles).omit({ id: true });
export const insertAiToolDefinitionSchema = createInsertSchema(aiToolDefinitions).omit({ id: true });
export const insertAiExecutionRunSchema = createInsertSchema(aiExecutionRuns).omit({ id: true });
export const insertAiMemorySchema = createInsertSchema(aiMemory).omit({ id: true });

export const insertAiConversationSchema = createInsertSchema(aiConversations).omit({ id: true });
export const insertAiMessageSchema = createInsertSchema(aiMessages).omit({ id: true });

// VA (Virtual Assistant) System
export const insertVaAgentSchema = createInsertSchema(vaAgents).omit({ 
  id: true, createdAt: true, updatedAt: true 
});
export const insertVaActionSchema = createInsertSchema(vaActions).omit({ 
  id: true, createdAt: true, updatedAt: true 
});
export const insertVaBriefingSchema = createInsertSchema(vaBriefings).omit({ 
  id: true, createdAt: true 
});
export const insertVaCalendarEventSchema = createInsertSchema(vaCalendarEvents).omit({ 
  id: true, createdAt: true, updatedAt: true 
});
export const insertVaTemplateSchema = createInsertSchema(vaTemplates).omit({ 
  id: true, createdAt: true, updatedAt: true 
});

// PROVIDER CACHE → shared/schema/platform-runtime.ts (DEFECT-0048)

// TEMPORAL SPINE — OPEN-DATA CHANGE EVENTS → shared/schema/platform-runtime.ts (DEFECT-0048)

// PILLAR 6 — CROSS-CUSTOMER DATA CACHE → shared/schema/platform-runtime.ts (DEFECT-0048)

// CUSTOM AUTONOMY RULES → shared/schema/autonomy-ops.ts (DEFECT-0048)

// ============================================
// TYPE EXPORTS
// ============================================

// Organizations
export type Organization = typeof organizations.$inferSelect;
export type InsertOrganization = z.infer<typeof insertOrganizationSchema>;

// Team Members
export type TeamMember = typeof teamMembers.$inferSelect;
export type InsertTeamMember = z.infer<typeof insertTeamMemberSchema>;

// Leads
export type Lead = typeof leads.$inferSelect;
export type InsertLead = z.infer<typeof insertLeadSchema>;

// Lead Activities
export type LeadActivity = typeof leadActivities.$inferSelect;
export type InsertLeadActivity = z.infer<typeof insertLeadActivitySchema>;

// Nurturing Stage Type
export type NurturingStage = "hot" | "warm" | "cold" | "dead" | "new";

// Properties
export type Property = typeof properties.$inferSelect;
export type InsertProperty = z.infer<typeof insertPropertySchema>;

// Indian-Country land status (Aniyah §2 — 25 USC §177, 25 CFR §152).
// Trust and restricted-fee parcels require BIA approval for any title transfer;
// fee-simple parcels follow standard alienability rules. 'unknown' means the
// status has not been verified by a human and auto-actions must be blocked.
export const LAND_STATUS_VALUES = [
  "fee",                    // Standard fee-simple — alienability rules apply normally
  "tribal_trust",           // Held in trust by US for a tribe (25 USC §177)
  "individual_trust",       // Held in trust by US for an individual Indian (allotment)
  "restricted_fee",         // Owned by Indian individual/tribe, alienation restricted
  "fee_within_reservation", // Fee-simple parcel inside reservation boundaries (still tribal-jurisdiction concerns)
  "off_reservation_trust",  // Trust land outside reservation boundaries
  "unknown",                // Not yet verified — auto-actions blocked
] as const;
export type LandStatus = (typeof LAND_STATUS_VALUES)[number];
export const landStatusSchema = z.enum(LAND_STATUS_VALUES);


// Deals
export type Deal = typeof deals.$inferSelect;
export type InsertDeal = z.infer<typeof insertDealSchema>;

// Notes
export type Note = typeof notes.$inferSelect;
export type InsertNote = z.infer<typeof insertNoteSchema>;

// Payments
export type Payment = typeof payments.$inferSelect;
export type InsertPayment = z.infer<typeof insertPaymentSchema>;

// Campaigns
export type Campaign = typeof campaigns.$inferSelect;
export type InsertCampaign = z.infer<typeof insertCampaignSchema>;

// Agent Configs
export type AgentConfig = typeof agentConfigs.$inferSelect;
export type InsertAgentConfig = z.infer<typeof insertAgentConfigSchema>;

// Agent Tasks
export type AgentTask = typeof agentTasks.$inferSelect;
export type InsertAgentTask = z.infer<typeof insertAgentTaskSchema>;

// Agent Runs (background agent status)
export type AgentRun = typeof agentRuns.$inferSelect;
export type InsertAgentRun = z.infer<typeof insertAgentRunSchema>;

// Conversations
export type Conversation = typeof conversations.$inferSelect;
export type InsertConversation = z.infer<typeof insertConversationSchema>;

// Messages
export type Message = typeof messages.$inferSelect;
export type InsertMessage = z.infer<typeof insertMessageSchema>;

// Activity Log
export type ActivityLogEntry = typeof activityLog.$inferSelect;

// Usage Events
export type UsageEvent = typeof usageEvents.$inferSelect;

// Usage Records
export type UsageRecord = typeof usageRecords.$inferSelect;
export type InsertUsageRecord = z.infer<typeof insertUsageRecordSchema>;

// Credit Transactions
export type CreditTransaction = typeof creditTransactions.$inferSelect;
export type InsertCreditTransaction = z.infer<typeof insertCreditTransactionSchema>;

// Usage Rates
export type UsageRate = typeof usageRates.$inferSelect;
export type InsertUsageRate = z.infer<typeof insertUsageRateSchema>;

// AI Agent Profiles
export type AiAgentProfile = typeof aiAgentProfiles.$inferSelect;
export type InsertAiAgentProfile = z.infer<typeof insertAiAgentProfileSchema>;

// AI Tool Definitions
export type AiToolDefinition = typeof aiToolDefinitions.$inferSelect;
export type InsertAiToolDefinition = z.infer<typeof insertAiToolDefinitionSchema>;

// AI Execution Runs
export type AiExecutionRun = typeof aiExecutionRuns.$inferSelect;
export type InsertAiExecutionRun = z.infer<typeof insertAiExecutionRunSchema>;

// AI Memory
export type AiMemory = typeof aiMemory.$inferSelect;
export type InsertAiMemory = z.infer<typeof insertAiMemorySchema>;

export type AiConversation = typeof aiConversations.$inferSelect;
export type InsertAiConversation = z.infer<typeof insertAiConversationSchema>;

export type AiMessage = typeof aiMessages.$inferSelect;
export type InsertAiMessage = z.infer<typeof insertAiMessageSchema>;

// VA (Virtual Assistant) System
export type VaAgent = typeof vaAgents.$inferSelect;
export type InsertVaAgent = z.infer<typeof insertVaAgentSchema>;

export type VaAction = typeof vaActions.$inferSelect;
export type InsertVaAction = z.infer<typeof insertVaActionSchema>;

export type VaBriefing = typeof vaBriefings.$inferSelect;
export type InsertVaBriefing = z.infer<typeof insertVaBriefingSchema>;

export type VaCalendarEvent = typeof vaCalendarEvents.$inferSelect;
export type InsertVaCalendarEvent = z.infer<typeof insertVaCalendarEventSchema>;

export type VaTemplate = typeof vaTemplates.$inferSelect;
export type InsertVaTemplate = z.infer<typeof insertVaTemplateSchema>;

// VA Agent Types
export type VaAgentType = "executive" | "sales" | "acquisitions" | "marketing" | "collections" | "research";
export type VaAutonomyLevel = "full_auto" | "supervised" | "manual";
export type VaActionStatus = "proposed" | "approved" | "executing" | "completed" | "failed" | "rejected" | "cancelled";

// DUE DILIGENCE CHECKLISTS → shared/schema/documents-diligence.ts (DEFECT-0048)

// DEAL CHECKLISTS (Stage Gate Due Diligence) → shared/schema/deal-lifecycle.ts (DEFECT-0048)

// ============================================
// USAGE ACTION TYPES & PRICING
// ============================================

export const USAGE_ACTION_TYPES = {
  email_sent: { name: "Email Sent", defaultCostCents: 1 }, // $0.01
  sms_sent: { name: "SMS Sent", defaultCostCents: 3 }, // $0.03
  ai_chat: { name: "AI Chat Request", defaultCostCents: 2 }, // $0.02
  ai_image: { name: "AI Image Generation", defaultCostCents: 25 }, // $0.25
  pdf_generated: { name: "PDF Document", defaultCostCents: 5 }, // $0.05
  comps_query: { name: "Comps Analysis", defaultCostCents: 10 }, // $0.10
  direct_mail: { name: "Direct Mail Piece", defaultCostCents: 75 }, // $0.75
} as const;

export type UsageActionType = keyof typeof USAGE_ACTION_TYPES;

// ============================================
// CREDIT PACKS
// ============================================

// Credit packs: priceCents is what the customer pays; amountCents is the
// credits (cents of usage) the webhook grants. Derived from the canonical
// catalogue — 1.5¢ per credit, founder decision 2026-10-08
// (shared/billing/credit-packs.ts). Never hand-set here.
export const CREDIT_PACKS = {
  pack_10: { name: CREDIT_PACK_CATALOG.pack_10.name, amountCents: CREDIT_PACK_CATALOG.pack_10.credits, priceCents: CREDIT_PACK_CATALOG.pack_10.priceCents },
  pack_25: { name: CREDIT_PACK_CATALOG.pack_25.name, amountCents: CREDIT_PACK_CATALOG.pack_25.credits, priceCents: CREDIT_PACK_CATALOG.pack_25.priceCents },
  pack_50: { name: CREDIT_PACK_CATALOG.pack_50.name, amountCents: CREDIT_PACK_CATALOG.pack_50.credits, priceCents: CREDIT_PACK_CATALOG.pack_50.priceCents },
  pack_100: { name: CREDIT_PACK_CATALOG.pack_100.name, amountCents: CREDIT_PACK_CATALOG.pack_100.credits, priceCents: CREDIT_PACK_CATALOG.pack_100.priceCents },
} as const;

export type CreditPackId = keyof typeof CREDIT_PACKS;

// ============================================
// SUBSCRIPTION TIERS CONFIGURATION
// ============================================

// `limits.monthlyCredits` was REMOVED 2026-10-09. It was a dead catalogue
// number ($250/mo on Scale, ~3x that plan's whole credit pool) that nothing
// granted after the dormant allowance grant was deleted — yet the public
// GET /api/subscription/tiers serialized it as if the plan included it. The
// included monthly credits are TIER_LIMITS[*].creditPool (tier-limits.ts); the
// public endpoint reports that (server/services/publicSubscriptionTiers.ts).
//
// Every NUMBER here is derived (2026-10-12). This table used to carry its own
// prices, lead/property/note caps, Pax turns and team-member counts, and they
// had drifted from the tables the gates enforce (TIER_LIMITS, TIER_PRICES_CENTS):
// Pro said 5,000 leads and 10 team members while the gate enforced 500 leads
// and 2 included seats (max 5); a "Sprout" plan at $29 and an Enterprise list
// price of $899 existed nowhere else. The table now keeps only what it alone
// owns — the per-tier feature keys — and projects names, prices and limits
// from the canonical tables, so it cannot drift (planTablesAgree.test.ts).
// Enterprise is negotiated: its price is null, never a guessed list price.
const SUBSCRIPTION_TIER_FEATURES = {
  free: ["basic_crm", "basic_inventory", "basic_notes"],
  starter: [
    "basic_crm", "basic_inventory", "basic_notes",
    "ai_due_diligence", "email_campaigns",
    "evening_review_dashboard", "deal_calculator",
    "tax_delinquent_import", "direct_mail_basic",
    "atlas_ai_assistant", "seller_intent", "comps_analysis",
    "skip_tracing_basic", "avm_basic"
  ],
  pro: [
    "advanced_crm", "advanced_inventory", "advanced_notes",
    "ai_due_diligence", "ai_marketing", "ai_buyer_communication",
    "email_campaigns", "sms_campaigns", "direct_mail",
    "payment_processing", "reporting",
    "atlas_ai_assistant", "seller_intent", "comps_analysis",
    "skip_tracing_full", "avm_full", "deal_hunter", "portfolio_health",
    "owner_financing_manager", "buyer_network", "negotiation_copilot",
    "market_intelligence", "deal_patterns", "acquisition_radar"
  ],
  scale: [
    "advanced_crm", "advanced_inventory", "advanced_notes",
    "ai_due_diligence", "ai_marketing", "ai_buyer_communication", "ai_custom_agents",
    "email_campaigns", "sms_campaigns", "direct_mail", "marketplace_syndication",
    "payment_processing", "advanced_reporting", "api_access", "webhooks",
    "priority_support", "custom_branding", "team_messaging",
    "atlas_ai_assistant", "seller_intent", "comps_analysis",
    "skip_tracing_full", "avm_full", "deal_hunter", "portfolio_health",
    "owner_financing_manager", "buyer_network", "negotiation_copilot",
    "market_intelligence", "deal_patterns", "acquisition_radar",
    "portfolio_optimizer", "portfolio_sentinel", "capital_markets",
    "va_management", "cohort_analysis", "territory_manager",
    "exchange_1031", "tax_optimization"
  ],
  enterprise: [
    "advanced_crm", "advanced_inventory", "advanced_notes",
    "ai_due_diligence", "ai_marketing", "ai_buyer_communication", "ai_custom_agents",
    "email_campaigns", "sms_campaigns", "direct_mail", "marketplace_syndication",
    "payment_processing", "advanced_reporting", "api_access", "webhooks",
    "priority_support", "custom_branding", "team_messaging",
    "white_label_portal", "dedicated_support", "compliance_exports", "custom_integrations",
    "atlas_ai_assistant", "seller_intent", "comps_analysis",
    "skip_tracing_full", "avm_full", "deal_hunter", "portfolio_health",
    "owner_financing_manager", "buyer_network", "negotiation_copilot",
    "market_intelligence", "deal_patterns", "acquisition_radar",
    "portfolio_optimizer", "portfolio_sentinel", "capital_markets",
    "va_management", "cohort_analysis", "territory_manager",
    "exchange_1031", "tax_optimization",
    "reseller_dashboard", "multi_org_management", "sso", "audit_logs_export"
  ],
} as const;

/** -1 = unlimited, the catalogue's historical encoding of a null limit. */
function catalogueLimit(n: number | null): number {
  return n === null ? -1 : n;
}

function subscriptionTierEntry<T extends keyof typeof SUBSCRIPTION_TIER_FEATURES>(tier: T) {
  const limits = TIER_LIMITS[tier];
  const paidTier: Tier | null = tier === "starter" || tier === "pro" || tier === "scale" ? tier : null;
  const pricing = paidTier ? TIER_PRICES_CENTS[paidTier] : null;
  return {
    name: pricing ? pricing.displayName : tier === "free" ? "Free" : "Enterprise",
    /** Monthly list price in whole dollars; null = negotiated (Enterprise). */
    price: pricing ? pricing.priceMonthlyCents / 100 : tier === "free" ? 0 : null,
    limits: {
      leads: catalogueLimit(limits.leads),
      properties: catalogueLimit(limits.properties),
      notes: catalogueLimit(limits.notes),
      includedSeats: limits.includedSeats,
      maxSeats: catalogueLimit(limits.maxSeats),
      aiRequestsPerMonth: catalogueLimit(limits.ai_requests),
      campaigns: catalogueLimit(limits.campaigns),
    },
    features: SUBSCRIPTION_TIER_FEATURES[tier],
  };
}

export const SUBSCRIPTION_TIERS = {
  free: subscriptionTierEntry("free"),
  starter: subscriptionTierEntry("starter"),
  pro: subscriptionTierEntry("pro"),
  scale: subscriptionTierEntry("scale"),
  enterprise: subscriptionTierEntry("enterprise"),
};

export type SubscriptionTier = keyof typeof SUBSCRIPTION_TIERS;

// AI CUSTOMER SUPPORT SYSTEM → shared/schema/support-desk.ts (DEFECT-0048)

// FEATURE REQUESTS → shared/schema/founder-intelligence.ts (DEFECT-0048)

// DUNNING & PAYMENT RECOVERY → shared/schema/billing-platform.ts (DEFECT-0048)

// FOUNDER ALERTS & SYSTEM NOTIFICATIONS → shared/schema/founder-intelligence.ts (DEFECT-0048)

// PAX OBSERVATIONS (Proactive Detection) → shared/schema/founder-intelligence.ts (DEFECT-0048)

// API JOB QUEUE → shared/schema/platform-runtime.ts (DEFECT-0048)

// DIGEST SUBSCRIPTIONS → shared/schema/comms-email.ts (DEFECT-0048)

// ACTIVITY EVENTS (Communication History Timeline) → shared/schema/comms-email.ts (DEFECT-0048)

// DRIP CAMPAIGN SEQUENCES (Multi-Touch Automation) → shared/schema/comms-email.ts (DEFECT-0048)

// A/B TESTING FRAMEWORK → shared/schema/crm-workspace.ts (DEFECT-0048)

// CUSTOM FIELDS SYSTEM (10.1) → shared/schema/crm-workspace.ts (DEFECT-0048)

// SAVED VIEWS / FILTERS (10.2) → shared/schema/crm-workspace.ts (DEFECT-0048)

// UI STATE (Tahoe E6 — server-backed useUiState) → shared/schema/crm-workspace.ts (DEFECT-0048)

// NOTIFICATION PREFERENCES (15.2) → shared/schema/ops-workflow.ts (DEFECT-0048)

// TASK MANAGEMENT SYSTEM (17.1, 17.2) → shared/schema/ops-workflow.ts (DEFECT-0048)

// COMPLIANCE: AUDIT LOG (20.1) → shared/schema/ops-workflow.ts (DEFECT-0048)

// TEAM MESSAGING SYSTEM → shared/schema/crm-workspace.ts (DEFECT-0048)

// ACQUISITION: TARGET COUNTIES & DATA SOURCES → shared/schema/acquisition-intel.ts (DEFECT-0048)

// COUNTY GIS ENDPOINTS (Free Parcel Data Sources) → shared/schema/acquisition-intel.ts (DEFECT-0048)

// COUNTY DISCOVERY QUEUE (Iris/Iyari — demand-driven coverage growth) → shared/schema/acquisition-intel.ts (DEFECT-0048)

// COUNTY SUPPLY ONBOARDS (County Supply Board, founder-only, 2026-12) → shared/schema/county-supply.ts (DEFECT-0048)

// PUBLIC PARCEL REPORTS (Tier 3A — /p/:state/:county/:apn permalinks) → shared/schema/parcel-data.ts (DEFECT-0048)

// COUNTY COVERAGE REQUEST (customer-facing "request this county" CTA) → shared/schema/parcel-data.ts (DEFECT-0048)

// PARCEL SNAPSHOTS (Centralized Parcel Cache) → shared/schema/parcel-data.ts (DEFECT-0048)

// PAID-DATA EVAL RESULTS (Iyari #6 + Lena #3) → shared/schema/parcel-data.ts (DEFECT-0048)

// ACQUISITION: OFFER LETTERS & BLIND OFFERS → shared/schema/deal-lifecycle.ts (DEFECT-0048)

// ACQUISITION: SKIP TRACING → shared/schema/deal-lifecycle.ts (DEFECT-0048)

// DUE DILIGENCE: CHECKLISTS & RESEARCH → shared/schema/documents-diligence.ts (DEFECT-0048)

// DISPOSITION: LISTINGS & SYNDICATION → shared/schema/deal-lifecycle.ts (DEFECT-0048)

// DOCUMENTS: TEMPLATES & E-SIGNATURES → shared/schema/documents-diligence.ts (DEFECT-0048)

// NATIVE E-SIGNATURES → shared/schema/documents-diligence.ts (DEFECT-0048)

// DOCUMENT VERSION HISTORY → shared/schema/deal-lifecycle.ts (DEFECT-0048)

// DOCUMENT PACKAGES → shared/schema/deal-lifecycle.ts (DEFECT-0048)

// AUTOMATION RULES ENGINE (8.1) → shared/schema/autonomy-ops.ts (DEFECT-0048)

// NOTIFICATIONS SYSTEM (8.3) → shared/schema/ops-workflow.ts (DEFECT-0048)

// JOB CURSORS (Prevent duplicate processing on restart) → shared/schema/platform-runtime.ts (DEFECT-0048)

// JOB LOCKS (Prevent duplicate execution in multi-instance deployment) → shared/schema/platform-runtime.ts (DEFECT-0048)

// CIRCUIT BREAKER STATE (Tier 1G — persisted provider-registry breaker) → shared/schema/platform-runtime.ts (DEFECT-0048)

// DEADMAN PAGE STATE (Tier 1H — persisted re-page throttle) → shared/schema/platform-runtime.ts (DEFECT-0048)

// EMAIL SENDER IDENTITIES → shared/schema/comms-email.ts (DEFECT-0048)

// INBOX MESSAGES (Inbound Email Replies) → shared/schema/comms-email.ts (DEFECT-0048)

// MAIL SENDER IDENTITIES (Direct Mail Return Addresses) → shared/schema/direct-mail.ts (DEFECT-0048)

// MAILING ORDERS (Direct Mail Campaign Orders) → shared/schema/direct-mail.ts (DEFECT-0048)

// MAILING ORDER PIECES (Individual Mail Pieces) → shared/schema/direct-mail.ts (DEFECT-0048)

// ============================================
// PILLAR 2 — Mail shipment + per-piece tables live further down
// ============================================
//
// The canonical mailShipments + mailShipmentPieces tables (rich version
// with status state-machine, 30-min hold window, audience snapshot,
// per-piece USPS scan timestamps + QR/inbound counters) are declared
// further down in this file alongside the rest of the Pillar 3 outreach
// surfaces. An earlier draft duplicated a thinner version here — removed
// (2026-05-22) so there's one canonical declaration.

// API USAGE LOGS (Cost Tracking) → shared/schema/platform-runtime.ts (DEFECT-0048)

// BORROWER SESSIONS (Session-based auth for borrower portal) → shared/schema/deal-lifecycle.ts (DEFECT-0048)

// BORROWER MESSAGES (Self-service messaging thread) → shared/schema/deal-lifecycle.ts (DEFECT-0048)

// DATA SOURCES (Free Data Endpoint Registry) → shared/schema/acquisition-intel.ts (DEFECT-0048)

// SUBSCRIPTION EVENTS (Tier change tracking for analytics) → shared/schema/subscription-analytics.ts (DEFECT-0048)

// SUBSCRIPTION HISTORY (Reactivation context — Renoir §1-§2) → shared/schema/subscription-analytics.ts (DEFECT-0048)

// ============================================
// CUSTOMER CONCENTRATION (Phase 3 Week 10)
// ============================================
// Daily snapshots of MRR concentration so the founder can spot single-
// customer or top-3 risk over time. Computed by jobs/customerConcentration.ts.
// alert_triggered/alert_severity carry the policy result so the surface
// can render historical bands without re-applying thresholds.

// MRR SNAPSHOTS (roadmap W4.5, 2026-07) → shared/schema/subscription-analytics.ts (DEFECT-0048)

// CUSTOMER UNIT ECONOMICS (Lavender Week 12) → shared/schema/subscription-analytics.ts (DEFECT-0048)

// DEFERRED REVENUE (Phase 3 Week 10) → shared/schema/billing-platform.ts (DEFECT-0048)

// CANCELLATION SURVEYS & REFUND REQUESTS → shared/schema/billing-platform.ts (DEFECT-0048)

// DATA SOURCE CACHE (Cached lookups from free sources) → shared/schema/parcel-data.ts (DEFECT-0048)

// DISCOVERED ENDPOINTS (Live GIS Discovery Results) → shared/schema/parcel-data.ts (DEFECT-0048)

// WORKFLOW AUTOMATION → shared/schema/ops-workflow.ts (DEFECT-0048)

// SCHEDULED TASKS (Automation with Retry Logic) → shared/schema/platform-runtime.ts (DEFECT-0048)

// PHASE 4: CLOSING & SERVICING AUTOMATION → shared/schema/deal-lifecycle.ts (DEFECT-0048)

// WRITING STYLE PROFILES → shared/schema/autonomy-ops.ts (DEFECT-0048)

// BROWSER AUTOMATION → shared/schema/autonomy-ops.ts (DEFECT-0048)

// LEAD QUALIFICATION & ESCALATION → shared/schema/deal-lifecycle.ts (DEFECT-0048)

// ACQUISITION RADAR - OPPORTUNITY SCORING → shared/schema/acquisition-intel.ts (DEFECT-0048)

// MARKET INTELLIGENCE - METRICS & PREDICTIONS → shared/schema/acquisition-intel.ts (DEFECT-0048)

// TAX SALE RESEARCH → shared/schema/acquisition-intel.ts (DEFECT-0048)

// ============================================
// PHASE 3: DUE DILIGENCE, INTENT, PRICING, PATTERNS
// ============================================

// Due Diligence Dossiers - investor-ready property reports
export const dueDiligenceDossiers = pgTable("due_diligence_dossiers", {
  id: serial("id").primaryKey(),
  organizationId: integer("organization_id").references(() => organizations.id).notNull(),
  propertyId: integer("property_id").references(() => properties.id).notNull(),
  
  // Request details
  requestedBy: integer("requested_by"), // team member who requested
  priority: text("priority").notNull().default("normal"), // urgent, high, normal, low
  
  // Pod execution tracking
  status: text("status").notNull().default("queued"), // queued, running, completed, failed
  startedAt: timestamp("started_at"),
  completedAt: timestamp("completed_at"),
  
  // Multi-agent pod assignment
  agentsAssigned: jsonb("agents_assigned").$type<{
    titleSearch?: { agentId: string; status: string; startedAt?: string; completedAt?: string };
    taxAnalysis?: { agentId: string; status: string; startedAt?: string; completedAt?: string };
    environmentalCheck?: { agentId: string; status: string; startedAt?: string; completedAt?: string };
    zoningReview?: { agentId: string; status: string; startedAt?: string; completedAt?: string };
    accessAnalysis?: { agentId: string; status: string; startedAt?: string; completedAt?: string };
    marketComps?: { agentId: string; status: string; startedAt?: string; completedAt?: string };
    ownerResearch?: { agentId: string; status: string; startedAt?: string; completedAt?: string };
  }>(),
  
  // Aggregated findings
  findings: jsonb("findings").$type<{
    titleStatus?: { clear: boolean; unverified?: boolean; issues?: string[]; liens?: string[]; encumbrances?: string[] };
    taxStatus?: { current: boolean; unverified?: boolean; amountDue?: number; yearsDelinquent?: number; specialAssessments?: string[] };
    environmental?: { clean: boolean; unverified?: boolean; concerns?: string[]; wetlands?: boolean; floodZone?: string };
    zoning?: { current: string; unverified?: boolean; allowedUses?: string[]; restrictions?: string[]; overlays?: string[] };
    access?: { type: string; legal: boolean; unverified?: boolean; easements?: string[]; roadMaintenance?: string };
    comps?: { medianPrice?: number; pricePerAcre?: number; salesCount?: number; trend?: string };
    owner?: { name: string | null; type: string; contactInfo?: string; motivationSignals?: string[] };
  }>(),
  
  // Scores and recommendations
  investabilityScore: integer("investability_score"), // 0-100 overall score
  riskScore: integer("risk_score"), // 0-100 (higher = more risky)
  
  scoreBreakdown: jsonb("score_breakdown").$type<{
    titleScore: number;
    taxScore: number;
    environmentalScore: number;
    zoningScore: number;
    accessScore: number;
    marketScore: number;
    ownerScore: number;
  }>(),
  
  recommendation: text("recommendation"), // strong_buy, buy, hold, pass, avoid
  recommendationReasoning: text("recommendation_reasoning"),
  
  // Red flags and highlights
  redFlags: jsonb("red_flags").$type<string[]>(),
  greenFlags: jsonb("green_flags").$type<string[]>(),
  
  // AI-generated summary
  executiveSummary: text("executive_summary"),
  detailedReport: text("detailed_report"),
  
  // Cost tracking
  apiCostsIncurred: numeric("api_costs_incurred"),
  
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
});

// Seller Intent Predictions - score likelihood of accepting offers
export const sellerIntentPredictions = pgTable("seller_intent_predictions", {
  id: serial("id").primaryKey(),
  organizationId: integer("organization_id").references(() => organizations.id).notNull(),
  leadId: integer("lead_id").references(() => leads.id).notNull(),
  propertyId: integer("property_id").references(() => properties.id),
  
  // Overall intent score
  intentScore: integer("intent_score").notNull(), // 0-100
  intentLevel: text("intent_level").notNull(), // very_high, high, moderate, low, very_low
  
  // Prediction confidence
  confidence: numeric("confidence").notNull(), // 0-1
  
  // Signal breakdown
  signals: jsonb("signals").$type<{
    // Urgency signals
    urgency?: {
      score: number;
      indicators: string[];
      mentions?: string[]; // "need to sell fast", "relocating", etc.
    };
    // Financial motivation
    financial?: {
      score: number;
      indicators: string[];
      taxDelinquent?: boolean;
      estimatedEquity?: number;
    };
    // Emotional/personal signals
    emotional?: {
      score: number;
      indicators: string[];
      lifeEvent?: string; // divorce, inheritance, retirement
    };
    // Engagement signals
    engagement?: {
      score: number;
      responseRate?: number;
      responseSpeed?: number; // avg hours to respond
      questionTypes?: string[];
    };
    // Price flexibility signals
    priceFlexibility?: {
      score: number;
      hasCountered?: boolean;
      counterPattern?: string;
      anchorAcceptance?: number;
    };
    // Competitive signals
    competition?: {
      score: number;
      otherOffersmentioned?: boolean;
      marketingProperty?: boolean;
    };
  }>(),
  
  // Historical accuracy (for learning)
  actualOutcome: text("actual_outcome"), // accepted, rejected, countered, no_response, withdrew
  outcomeRecordedAt: timestamp("outcome_recorded_at"),
  predictionAccurate: boolean("prediction_accurate"),
  
  // Recommended approach
  recommendedApproach: text("recommended_approach"), // standard, patient, walk_away (rows before 2026-12-23 may hold "aggressive")
  approachReasoning: text("approach_reasoning"),
  suggestedOfferRange: jsonb("suggested_offer_range").$type<{
    min: number;
    optimal: number;
    max: number;
    /** Set when the figure was worked out from the land. Older rows weren't. */
    basis?: "land";
    howItWasWorkedOut?: string;
  }>(),
  
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
});

// Price Recommendations - optimal offer/list price suggestions
export const priceRecommendations = pgTable("price_recommendations", {
  id: serial("id").primaryKey(),
  organizationId: integer("organization_id").references(() => organizations.id).notNull(),
  propertyId: integer("property_id").references(() => properties.id).notNull(),
  
  // Type of recommendation
  recommendationType: text("recommendation_type").notNull(), // acquisition_offer, disposition_list, counter_offer
  
  // Price recommendations
  recommendedPrice: numeric("recommended_price").notNull(),
  priceRangeMin: numeric("price_range_min").notNull(),
  priceRangeMax: numeric("price_range_max").notNull(),
  
  // Confidence
  confidence: numeric("confidence").notNull(), // 0-1
  
  // Analysis inputs
  comparablesSummary: jsonb("comparables_summary").$type<{
    count: number;
    medianPricePerAcre: number;
    avgDaysOnMarket?: number;
    recentTrend?: string;
    comps?: Array<{
      apn: string;
      salePrice: number;
      acres: number;
      pricePerAcre: number;
      saleDate: string;
      distance?: number;
      similarityScore?: number;
    }>;
  }>(),
  
  // Adjustment factors
  adjustments: jsonb("adjustments").$type<{
    sizeAdjustment?: { factor: number; reason: string };
    accessAdjustment?: { factor: number; reason: string };
    zoningAdjustment?: { factor: number; reason: string };
    utilitiesAdjustment?: { factor: number; reason: string };
    terrainAdjustment?: { factor: number; reason: string };
    marketTrendAdjustment?: { factor: number; reason: string };
    sellerMotivationAdjustment?: { factor: number; reason: string };
    holdingCostAdjustment?: { factor: number; reason: string };
  }>(),
  
  // Strategic factors
  strategy: jsonb("strategy").$type<{
    targetMargin?: number; // desired profit margin
    competitionLevel?: string;
    marketTiming?: string;
    negotiationRoom?: number; // % buffer for negotiation
    quickSaleDiscount?: number; // discount for faster sale
  }>(),
  
  // AI reasoning
  reasoning: text("reasoning"),
  
  // Outcome tracking
  actualPrice: numeric("actual_price"),
  priceAccepted: boolean("price_accepted"),
  outcomeRecordedAt: timestamp("outcome_recorded_at"),
  
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
});

// Deal Patterns - historical patterns for similarity matching
export const dealPatterns = pgTable("deal_patterns", {
  id: serial("id").primaryKey(),
  organizationId: integer("organization_id").references(() => organizations.id).notNull(),
  dealId: integer("deal_id").references(() => deals.id).notNull(),
  
  // Pattern fingerprint for similarity matching
  fingerprint: jsonb("fingerprint").$type<{
    // Property characteristics
    property: {
      acreage: number;
      county: string;
      state: string;
      zoning?: string;
      terrain?: string;
      roadAccess?: string;
      utilities?: string[];
    };
    // Deal metrics
    deal: {
      type: string; // acquisition/disposition
      offerToAskRatio?: number;
      daysToClose?: number;
      negotiationRounds?: number;
      finalMargin?: number;
    };
    // Seller characteristics
    seller?: {
      type?: string; // individual, corporate, estate
      motivation?: string[];
      responsePattern?: string;
    };
    // Market context
    market?: {
      pricePerAcre: number;
      marketTrend?: string;
      competitionLevel?: string;
    };
  }>(),
  
  // Outcome
  outcome: text("outcome").notNull(), // success, partial_success, failure
  profitAmount: numeric("profit_amount"),
  roiPercent: numeric("roi_percent"),
  daysToComplete: integer("days_to_complete"),
  
  // Lessons learned
  successFactors: jsonb("success_factors").$type<string[]>(),
  challengesFaced: jsonb("challenges_faced").$type<string[]>(),
  lessonsLearned: jsonb("lessons_learned").$type<string[]>(),
  
  // Pattern usage tracking
  timesMatched: integer("times_matched").default(0),
  matchSuccessRate: numeric("match_success_rate"),
  
  // Embedding for similarity search — pgvector(1536) for OpenAI
  // `text-embedding-3-small`. See migration 0052 + the vectorColumn
  // custom type at the top of this file.
  embeddingVector: vectorColumn("embedding_vector", { dimensions: 1536 }),

  // Tracks when the embedding was last (re-)generated so the rolling
  // 7-day refresh job can sweep stale rows. See server/jobs/embeddingRefresh.ts.
  embeddingRefreshedAt: timestamp("embedding_refreshed_at"),

  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
}, (table) => [
  // Tahoe L3 shard-readiness composite — every tenant-bound pattern
  // lookup probes this index first. Pairs with the org-scoped HNSW
  // candidate set in server/services/dealPatterns/*.
  index("deal_patterns_org_outcome_created_idx").on(
    table.organizationId,
    table.outcome,
    table.createdAt,
  ),
  index("deal_patterns_org_deal_idx").on(table.organizationId, table.dealId),
]);

// Deal Pattern Matches - when we find similar deals
export const dealPatternMatches = pgTable("deal_pattern_matches", {
  id: serial("id").primaryKey(),
  organizationId: integer("organization_id").references(() => organizations.id).notNull(),
  
  // Current property/deal being analyzed
  targetPropertyId: integer("target_property_id").references(() => properties.id),
  targetDealId: integer("target_deal_id").references(() => deals.id),
  
  // Matched historical pattern
  patternId: integer("pattern_id").references(() => dealPatterns.id).notNull(),
  
  // Similarity metrics
  similarityScore: numeric("similarity_score").notNull(), // 0-1
  matchedDimensions: jsonb("matched_dimensions").$type<{
    propertyMatch: number;
    dealMatch: number;
    sellerMatch: number;
    marketMatch: number;
  }>(),
  
  // Insights derived
  insights: jsonb("insights").$type<{
    recommendedOffer?: number;
    expectedNegotiationRounds?: number;
    estimatedDaysToClose?: number;
    suggestedApproach?: string;
    watchOutFor?: string[];
    leveragePoints?: string[];
  }>(),
  
  // Outcome tracking
  insightsApplied: boolean("insights_applied").default(false),
  actualOutcome: text("actual_outcome"),
  insightHelpful: boolean("insight_helpful"),

  createdAt: timestamp("created_at").defaultNow(),
}, (table) => [
  // Tahoe L3 shard-readiness composite — match lookups for a tenant
  // newest-first land on this index.
  index("deal_pattern_matches_org_created_idx").on(
    table.organizationId,
    table.createdAt,
  ),
  index("deal_pattern_matches_org_pattern_idx").on(
    table.organizationId,
    table.patternId,
  ),
]);

export const insertDueDiligenceDossierSchema = createInsertSchema(dueDiligenceDossiers).omit({
  id: true,
  createdAt: true,
  updatedAt: true,
});
export type InsertDueDiligenceDossier = z.infer<typeof insertDueDiligenceDossierSchema>;
export type DueDiligenceDossier = typeof dueDiligenceDossiers.$inferSelect;

export const insertSellerIntentPredictionSchema = createInsertSchema(sellerIntentPredictions).omit({
  id: true,
  createdAt: true,
  updatedAt: true,
});
export type InsertSellerIntentPrediction = z.infer<typeof insertSellerIntentPredictionSchema>;
export type SellerIntentPrediction = typeof sellerIntentPredictions.$inferSelect;

export const insertPriceRecommendationSchema = createInsertSchema(priceRecommendations).omit({
  id: true,
  createdAt: true,
  updatedAt: true,
});
export type InsertPriceRecommendation = z.infer<typeof insertPriceRecommendationSchema>;
export type PriceRecommendation = typeof priceRecommendations.$inferSelect;

export const insertDealPatternSchema = createInsertSchema(dealPatterns).omit({
  id: true,
  createdAt: true,
  updatedAt: true,
});
export type InsertDealPattern = z.infer<typeof insertDealPatternSchema>;
export type DealPattern = typeof dealPatterns.$inferSelect;

export const insertDealPatternMatchSchema = createInsertSchema(dealPatternMatches).omit({
  id: true,
  createdAt: true,
});
export type InsertDealPatternMatch = z.infer<typeof insertDealPatternMatchSchema>;
export type DealPatternMatch = typeof dealPatternMatches.$inferSelect;

// PHASE 4: NEGOTIATION, SEQUENCES, VOICE/CALL AI → shared/schema/deal-lifecycle.ts (DEFECT-0048)

// PHASE 5: PORTFOLIO, DOCUMENTS, CASH FLOW, COMPLIANCE → shared/schema/documents-diligence.ts (DEFECT-0048)

// PHASE 6: BUYER MATCHING, QUALIFICATION, DISPOSITION → shared/schema/documents-diligence.ts (DEFECT-0048)

// PLAYBOOKS - Guided Workflows → shared/schema/deal-lifecycle.ts (DEFECT-0048)

// WORKSPACE PRESETS - Power User Features → shared/schema/crm-workspace.ts (DEFECT-0048)

// SUPPORT TICKETS & KNOWLEDGE BASE → shared/schema/support-desk.ts (DEFECT-0048)

// PHASE 1: INTELLIGENCE AMPLIFICATION → shared/schema/acquisition-intel.ts (DEFECT-0048)

// FOUNDER AUTOPILOT — per-domain earned-autonomy (the Trust Ledger) → shared/schema/founder-intelligence.ts (DEFECT-0048)

// ============================================================================
// MARKETPLACE + FINANCIAL INTEL + CAPITAL MARKETS + VOICE/VISUAL + ACADEMY +
// REGULATORY AI + WHITE-LABEL + STRIPE WEBHOOK DEDUP — extracted to
// ./schema/marketplace.ts
// ============================================================================
export * from "./schema/marketplace";


// ============================================================================
// AI TELEMETRY — extracted to ./schema/ai-telemetry.ts
// ============================================================================
export * from "./schema/ai-telemetry";

// ============================================================================
// API TELEMETRY SAMPLES (L14 — durable backing store for per-route counters).
// ============================================================================
export * from "./schema/api-telemetry-samples";

// ============================================================================
// API TELEMETRY ROLLUP MONTHLY (L14 follow-up — system-wide aggregate after
// the 30-day rolling purge of api_telemetry_samples).
// ============================================================================
export * from "./schema/api-telemetry-rollup-monthly";

// ============================================================================
// IR SEVERITY LADDER (Tahoe Tess — single source of truth for the
// incident-response / system_alerts severity ladder; locks free strings).
// ============================================================================
export * from "./schema/ir-severity";

// ============================================================================
// RESERVE FLOOR COMPLIANCE LOG (Tahoe L6 — capital-ladder enforcement).
// ============================================================================
export * from "./schema/reserve-floor-checks";

// ============================================================================
// COMPLIANCE / INVESTOR-VERIFICATION / FEES / TAX-BASIS / ML-REGISTRY —
// extracted to ./schema/compliance.ts
// ============================================================================
export * from "./schema/compliance";

// ============================================================================
// TIER 2D — bounded, audited calibration-threshold adjustments for the Pax
// support auto-resolve grader. Lives in ./schema/calibration-threshold-adjustments.ts
// ============================================================================
export * from "./schema/calibration-threshold-adjustments";

// ============================================================================
// REG-Z §1026.41 + §1026.36(c) — periodic statements, payment
// applications, suspense bucket, late-fee non-pyramiding.
// Lives in ./schema/reg-z.ts so a CFPB examiner reading the codebase can
// see every regulated field in one place.
// ============================================================================
export * from "./schema/reg-z";

// DEAL ROOM MESSAGES & DOCUMENTS (Tasks 45-52) → shared/schema/documents-diligence.ts (DEFECT-0048)

// PASSIVE COMMAND CENTER — FOUNDER INTELLIGENCE → shared/schema/founder-intelligence.ts (DEFECT-0048)

export * from "./schema/operational-state";

// Strategic proposals — proactive "what should we do this month"
// layer. Agents generate weekly proposals; a monthly synthesis step
// picks the top 3-5 and stamps them with a monthKey for the founder
// letter's "Next month's focus" section.
export const strategicProposals = pgTable("strategic_proposals", {
  id: serial("id").primaryKey(),
  proposedBy: text("proposed_by").notNull(), // agent codename or 'synthesis'
  weekKey: text("week_key").notNull(),       // YYYY-WW ISO week
  monthKey: text("month_key"),               // YYYY-MM when synthesized
  title: text("title").notNull(),
  rationale: text("rationale").notNull(),
  estimatedImpactCents: integer("estimated_impact_cents"),
  confidence: integer("confidence").notNull().default(50), // 0-100
  category: text("category").notNull(),      // revenue | retention | product | ops | risk
  supportingDataKeys: jsonb("supporting_data_keys").$type<string[]>().default([]),
  status: text("status").notNull().default("proposed"), // proposed | synthesized | approved | rejected | executed | deferred
  founderFeedback: text("founder_feedback"),
  resolvedAt: timestamp("resolved_at"),
  resolvedBy: text("resolved_by"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
}, (table) => [
  index("strategic_proposals_week_idx").on(table.weekKey),
  index("strategic_proposals_month_idx").on(table.monthKey),
  index("strategic_proposals_status_idx").on(table.status),
  index("strategic_proposals_proposed_by_idx").on(table.proposedBy),
]);

export type StrategicProposal = typeof strategicProposals.$inferSelect;

// Monthly founder letter — narrative interface replacing the dashboard
// as primary surface for the "1 hour/month" founder operation. One row
// per month, regeneratable until delivered.
export const founderLetters = pgTable("founder_letters", {
  id: serial("id").primaryKey(),
  monthKey: text("month_key").notNull().unique(), // YYYY-MM
  letterMarkdown: text("letter_markdown").notNull(),
  summaryJson: jsonb("summary_json").$type<Record<string, any>>().notNull(),
  pendingFounderDecision: text("pending_founder_decision"), // the one thing to decide
  generatedAt: timestamp("generated_at").notNull().defaultNow(),
  deliveredAt: timestamp("delivered_at"),
  status: text("status").notNull().default("draft"), // draft | delivered | archived
}, (table) => [
  index("founder_letters_month_idx").on(table.monthKey),
  index("founder_letters_status_idx").on(table.status),
]);

export type FounderLetter = typeof founderLetters.$inferSelect;

// Platform Config — encrypted key-value store for founder-managed credentials
// Values are AES-256 encrypted at rest. The configManager service merges these
// into process.env at startup so all existing code continues to work unchanged.
// NAMED SECRETS EXCEPTION (P12-2): this platform-level store is the named
// exception to the per-org credential consolidation — see
// docs/company/credential-consolidation-plan.md. Not a migration target.
export const platformConfig = pgTable("platform_config", {
  id: serial("id").primaryKey(),
  key: text("key").notNull().unique(),           // e.g. "STRIPE_SECRET_KEY"
  encryptedValue: text("encrypted_value"),        // AES-256-GCM encrypted, null = delete
  service: text("service").notNull(),             // e.g. "stripe" | "aws" | "openrouter"
  label: text("label").notNull(),                 // Human-readable label
  isSecret: boolean("is_secret").notNull().default(true),
  isRequired: boolean("is_required").notNull().default(false),
  validatedAt: timestamp("validated_at"),         // last time this credential was verified OK
  validationStatus: text("validation_status"),    // "ok" | "error" | null
  validationMessage: text("validation_message"),
  updatedAt: timestamp("updated_at").defaultNow(),
  createdAt: timestamp("created_at").defaultNow(),
}, (table) => [
  index("platform_config_key_idx").on(table.key),
  index("platform_config_service_idx").on(table.service),
]);

export const insertPlatformConfigSchema = createInsertSchema(platformConfig).omit({ id: true, createdAt: true });
export type InsertPlatformConfig = z.infer<typeof insertPlatformConfigSchema>;
export type PlatformConfig = typeof platformConfig.$inferSelect;

// PLATFORM FEATURE FLAGS (Founder-controlled feature visibility) → shared/schema/founder-intelligence.ts (DEFECT-0048)

// PRICING CONFIG (Founder-controlled pricing + promotions) → shared/schema/founder-intelligence.ts (DEFECT-0048)

// AUTONOMOUS OBSERVATORY → shared/schema/founder-intelligence.ts (DEFECT-0048)

// CAMPAIGN VARIANTS (A/B Test Framework) → shared/schema/direct-mail.ts (DEFECT-0048)

// ============================================
// ORGANIZATION API KEYS — RETIRED (P9-1, migration 0318)
// ============================================
// The org_api_keys table declaration lived here until 2026-11-29. The
// /api/org/api-keys surface (its only reader/writer) was retired
// 2026-11-08 (W3.6-B); the keys it minted were accepted by no endpoint.
// The founder approved deleting the table and its rows through the
// deletion-ledger process on 2026-11-29; migration 0318 drops the table
// (guarded: any row stops the drop and escalates). Customer-issued API
// keys remain deferred to ~50 customers on the expansion ladder — a
// future surface starts from the canonical `api_keys` store, not this one.

// SELF-EVOLUTION ENGINE TABLES → shared/schema/founder-intelligence.ts (DEFECT-0048)

// CAMPAIGN LEADS → shared/schema/direct-mail.ts (DEFECT-0048)

// COUNTY MARKETS → shared/schema/acquisition-intel.ts (DEFECT-0048)

// TERRITORIES → shared/schema/acquisition-intel.ts (DEFECT-0048)

// ============================================
// NOTES RECEIVABLE
// ============================================

export const notesReceivable = pgTable("notes_receivable", {
  id: serial("id").primaryKey(),
  organizationId: integer("organization_id").notNull(),
  remainingBalance: numeric("remaining_balance").default("0"),
  status: text("status").notNull().default("active"),
  createdAt: timestamp("created_at").defaultNow(),
});

// DAILY DEAL FEED (Section 1) → shared/schema/acquisition-intel.ts (DEFECT-0048)

// ENTITY COMMENTS (Section 11) → shared/schema/ops-workflow.ts (DEFECT-0048)

// BETA ANALYTICS TABLES → shared/schema/founder-intelligence.ts (DEFECT-0048)

// FOUNDER BRIEFS TABLE (for agent digest/reports) → shared/schema/founder-intelligence.ts (DEFECT-0048)

// PROCESSED FEEDBACK TABLE (for AI categorization) → shared/schema/founder-intelligence.ts (DEFECT-0048)

// PLATFORM COMPLETION TABLES → shared/schema/founder-intelligence.ts (DEFECT-0048)

// ============================================
// COUNTY REVIEWS (Community Intelligence)
// ============================================

export const countyReviews = pgTable("county_reviews", {
  id: serial("id").primaryKey(),
  organizationId: integer("organization_id").references(() => organizations.id).notNull(),
  state: text("state").notNull(),
  county: text("county").notNull(),
  rating: integer("rating").notNull(),
  pros: text("pros").notNull(),
  cons: text("cons").notNull(),
  investorTrustScore: integer("investor_trust_score"),
  verifiedDeals: integer("verified_deals"),
  createdAt: timestamp("created_at").defaultNow(),
});
export const insertNoteReceivableSchema = createInsertSchema(notesReceivable).omit({ id: true, createdAt: true });
export type NoteReceivable = typeof notesReceivable.$inferSelect;
export type InsertNoteReceivable = z.infer<typeof insertNoteReceivableSchema>;

// SOVEREIGN COMPANY PROTOCOL — AI TEAM → shared/schema/sovereign-protocol.ts (DEFECT-0048)

// SOVEREIGN COMPANY PROTOCOL v4 → shared/schema/sovereign-protocol.ts (DEFECT-0048)

// SOVEREIGN COMPANY PROTOCOL v6 — THE SELF-RUNNING COMPANY → shared/schema/sovereign-protocol.ts (DEFECT-0048)

// SOVEREIGN COMPANY PROTOCOL v7 — THE LEARNING COMPANY → shared/schema/sovereign-protocol.ts (DEFECT-0048)

// SOVEREIGN COMPANY PROTOCOL v8 — THE LIVING ORGANIZATION → shared/schema/sovereign-protocol.ts (DEFECT-0048)

// SOVEREIGN COMPANY PROTOCOL v9 — THE SELF-RUNNING COMPANY → shared/schema/sovereign-protocol.ts (DEFECT-0048)

// SOVEREIGN COMPANY PROTOCOL v10 — THE CONSCIOUS ORGANIZATION → shared/schema/sovereign-protocol.ts (DEFECT-0048)

// SOVEREIGN COMPANY PROTOCOL v11 — THE ANTICIPATORY ENTERPRISE → shared/schema/sovereign-protocol.ts (DEFECT-0048)


// SOVEREIGN COMPANY PROTOCOL v12 — THE REAL RUNTIME → shared/schema/sovereign-protocol.ts (DEFECT-0048)


// SOVEREIGN COMPANY PROTOCOL V13 — THE SENTIENT ENTERPRISE → shared/schema/sovereign-protocol.ts (DEFECT-0048)


// PLATFORM ISSUES (Atlas CTO issue tracking) → shared/schema/founder-intelligence.ts (DEFECT-0048)

// CONTENT DRAFTS (Beacon marketing drafts) → shared/schema/founder-intelligence.ts (DEFECT-0048)

// ADJACENT VERTICALS WAITLIST → shared/schema/founder-intelligence.ts (DEFECT-0048)

// FEEDBACK SUBMISSIONS → shared/schema/founder-intelligence.ts (DEFECT-0048)

// INTEGRATION STATUS (Founder Dashboard) → shared/schema/founder-intelligence.ts (DEFECT-0048)

// ============================================================================
// ACCOUNTING + OPS — extracted to ./schema/accounting-ops.ts
// ============================================================================
export * from "./schema/accounting-ops";

// ============================================================================
// FOUNDER AUTOPILOT — immune-system run reports (./schema/autopilot-immune.ts)
// ============================================================================
export * from "./schema/autopilot-immune";

// ============================================================================
// FOUNDER AUTOPILOT — persisted WitnessGrants (./schema/autopilot-witness-grants.ts)
// ============================================================================
export * from "./schema/autopilot-witness-grants";

// ============================================================================
// PLATFORM CONNECTIONS — founder-entered platform credentials
// (./schema/platform-connections.ts)
// ============================================================================
export * from "./schema/platform-connections";
export * from "./schema/connected-mailboxes";

// ============================================================================
// UNATTACHED INBOUND REPLIES — SMS from numbers matching no lead
// (./schema/unattached-inbound.ts)
// ============================================================================
export * from "./schema/unattached-inbound";


// ============================================================================
// NOTE INVESTOR VERTICAL — extracted to ./schema/notes-vertical.ts
// ============================================================================
export * from "./schema/notes-vertical";
// Borrower ACH autopay (NACHA authorization + debit ledger). Re-exported so
// every gate that reads the barrel — the DSAR coverage gate, the column
// mirror — sees these tables (data audit D-7: they were declared here but
// invisible to both, so an access request answered without them).
export * from "./schema/ach-autopay";

// ============================================================================
// SETTLEMENT & DOCUMENTS RAIL — extracted to ./schema/settlement-rail.ts
// ============================================================================
export * from "./schema/settlement-rail";

// ============================================================================
// WHOLESALE VERTICAL — extracted to ./schema/wholesale.ts
// ============================================================================
export * from "./schema/wholesale";

// ============================================================================
// SUBDIVISION VERTICAL — extracted to ./schema/subdivision.ts
// ============================================================================
export * from "./schema/subdivision";
// Subdivision V1 Leg 1 — the buildability screen's append-only run record (migration 0304) — ./schema/subdivision-screen-runs.ts
export * from "./schema/subdivision-screen-runs";

// ============================================================================
// PUSH SUBSCRIPTIONS — web-push endpoint registry (migration 0006; declared
// 2026-11-18 as the census cure) — ./schema/push-subscriptions.ts
// ============================================================================
export * from "./schema/push-subscriptions";

// ============================================================================
// EARNEST MONEY EVENTS — append-only EMD event log (migration 0086; declared
// 2026-11-19 as the census cure) — ./schema/earnest-money-events.ts
// ============================================================================
export * from "./schema/earnest-money-events";

// ============================================================================
// FIX-AND-FLIP VERTICAL — extracted to ./schema/fix-and-flip.ts
// ============================================================================
export * from "./schema/fix-and-flip";
export * from "./schema/forecasting";
export * from "./schema/trust";
export * from "./schema/growth";

// ============================================================================
// BUY-AND-HOLD / RENTAL VERTICAL — extracted to ./schema/rental.ts
// ============================================================================
export * from "./schema/rental";

// ============================================================================
// MIGRATION/ETL — extracted to ./schema/etl.ts
// ============================================================================
export * from "./schema/etl";
// D2e — the append-only purpose ledger (person-adjacent lookups) — ./schema/purpose-ledger.ts
export * from "./schema/purpose-ledger";
// D2b — immutable dataset releases + the release pointer — ./schema/dataset-releases.ts
export * from "./schema/dataset-releases";
// D2c — APIDs, APN validity windows, lineage events — ./schema/parcel-apid.ts
export * from "./schema/parcel-apid";
export * from "./schema/note-observations";
export * from "./schema/note-events";
export * from "./schema/wholesale-buy-boxes";
export * from "./schema/note-origination-records";
export * from "./schema/tax-v1";

// ============================================================================
// DEAL DOCUMENT STORE — uploaded_documents (./schema/uploaded-documents.ts).
// The customer's OWN PDFs attached to a deal, a property or an acquired note —
// the mirror of generated_documents (what AcreOS produced). Re-exported here
// because the single drizzle schema source (drizzle.config.ts -> this file) is
// what `drizzle-kit push` reads; prod mirrors the DDL via scripts/migrate.mjs
// (migration 0310).
// ============================================================================
export * from "./schema/uploaded-documents";

// ============================================================================
// FINANCIAL LEDGER + MAIL SHIPMENTS — extracted to ./schema/finance.ts
// ============================================================================
export * from "./schema/finance";

// ============================================================================
// PUBLIC API v0 — extracted to ./schema/public-api.ts
// ============================================================================
export * from "./schema/public-api";

// ============================================================================
// PHASE 0 HARDENING — bot-signal capture + OFAC SDN hash table
// ============================================================================
export * from "./schema/hardening";

// ============================================================================
// BEATRICE — Pax continuous-audit ledger (constitutional compliance audit)
// ============================================================================
export * from "./schema/pax-audit";

// ============================================================================
// PHASE D1 — per-user Pax context (vertical / experience / goals / geo)
// ============================================================================
export * from "./schema/pax-user-context";

// ============================================================================
// E2 slice 1 leg 2 — the morning brief archive (migration 0303)
// ============================================================================
export * from "./schema/pax-morning-briefs";

// ============================================================================
// SOLENE — self-audit ledger (operating-discipline drift detection)
// ============================================================================
export * from "./schema/solene-audit";

// ============================================================================
// SOLENE — capital event ledger (per-session + per-day spend tracker)
// ============================================================================
export * from "./schema/solene-capital";

// ============================================================================
// SOLENE — proactive page-event ledger (urgent / critical pages to Tom)
// ============================================================================
export * from "./schema/solene-page";

// ============================================================================
// SOLENE — inter-agent direct messages (correlation-based DM table). This is
// the CANONICAL `agent_messages` table that physically exists in prod (created
// 2026-06-03, migrate.mjs). Re-exported here so `agentMessages` resolves to
// the real table from `@shared/schema` and the schema-column validator (which
// indexes only shared/schema.ts) sees the live column set. The typed-channel
// broadcast bus that previously squatted this name now lives on its own
// `agent_channel_messages` table (see agentChannelMessages above).
// ============================================================================
export * from "./schema/solene-agent-messages";

// ============================================================================
// SOLENE — team-system audit (overarching team-as-a-system elite-bar audit)
// ============================================================================
export * from "./schema/team-system-audit";

// ============================================================================
// SOLENE — customer-surface ErrorBoundary trip ledger
// ============================================================================
export * from "./schema/error-boundary-trips";

// ============================================================================
// SOLENE — real agent-dispatch queue + result ledger (Layer 1 capability #1)
// ============================================================================
export * from "./schema/solene-dispatch";

// ============================================================================
// QUINN + BEATRICE — Pax refusal payload ledger (Tahoe wave E9 — customer
// recourse substrate). Every customer-facing refusal cites an immutable.
// ============================================================================
export * from "./schema/pax-refusal-payloads";

// ============================================================================
// QUINN + BEATRICE — Pax decision appeals ledger (Tahoe wave E9 — customer
// recourse lifecycle: open → under_review → upheld | reversed).
// ============================================================================
export * from "./schema/pax-decision-appeals";

// ============================================================================
// RAFE — The Recourse Loop draft ledger (every negative customer signal →
// a drafted, personal, same-hour human reply; one founder queue, auditable).
// ============================================================================
export * from "./schema/recourse-drafts";

// ============================================================================
// QUINN — Transparency report substrate (Tahoe wave E9 — rolling 90-day
// aggregation; nightly job populates, /transparency surface ships later).
// ============================================================================
export * from "./schema/transparency-reports";

// ============================================================================
// LENA + IRIS + BEATRICE — Founder Life-Cockpit (FOUNDER-SIDE ONLY).
// Founder-scoped (founder_user_id), NOT org-scoped customer data. Encrypted
// personal-tax + income + obligations + document-vault substrate. Migration 0123.
// ============================================================================
export * from "./schema/founder-life-cockpit";

// ============================================================================
// IRIS — shared continuous-audit substrate (domain_audit_findings).
// COMPANY/FOUNDER-LEVEL (no organization_id). Six domains write findings; the
// founder Command cockpit renders "is it green?". Migration 0135.
// ============================================================================
export * from "./schema/domain-audit-findings";

// ============================================================================
// SOLENE — Founder collaboration asks (solene_founder_asks).
// FOUNDER-SIDE ONLY. Powers /api/founder/asks. Re-exported here so the single
// drizzle schema source (drizzle.config.ts) creates the table on db:push;
// prod mirrors the DDL via scripts/migrate.mjs.
// ============================================================================
export * from "./schema/solene-founder-collab";

// ============================================================================
// SCHEMA SOURCE-OF-TRUTH DRIFT CLOSURE (Iris).
// The 34 sub-modules below define tables that previously existed in prod only
// because scripts/migrate.mjs (raw SQL, the prod release_command) mirrors their
// DDL — they were NOT re-exported from this single drizzle schema source
// (drizzle.config.ts -> ./shared/schema.ts), so `drizzle-kit push` (the local
// db-build path) never created them, causing spurious local 500s (e.g. missing
// `solene_conversations`). These re-exports are PURELY ADDITIVE: no table
// definition is changed; they only make db:push match migrate.mjs. Alphabetized.
// ============================================================================
export * from "./schema/agent-codenames";
export * from "./schema/beatrice-regwatch";
export * from "./schema/external-watch";
export * from "./schema/iris-perf";
export * from "./schema/krieger-audit";
export * from "./schema/onboarding-funnel";
export * from "./schema/pax-verticals";
export * from "./schema/solene-adversarial-tests";
export * from "./schema/solene-agent-claims";
export * from "./schema/solene-agent-identity";
export * from "./schema/solene-capability-proposals";
export * from "./schema/solene-chat-config";
export * from "./schema/solene-confidence-observations";
// NOT re-exported: solene-constitutional-violations is a server-only audit
// table; server code imports it directly from the sub-module path and its
// table is created in prod by scripts/migrate.mjs. (Historically it also
// imported the server-only "@sovereign/immutables" alias — that import now
// lives in server/services/solene/constitutionalGuard.ts, enforced by
// scripts/check-boundaries.mjs.)
export * from "./schema/solene-conversations";
export * from "./schema/solene-counterfactuals";
export * from "./schema/solene-decision-traces";
export * from "./schema/solene-distributed-reasoning";
export * from "./schema/solene-embeddings";
export * from "./schema/solene-evidence-weights";
export * from "./schema/solene-failure-modes";
export * from "./schema/solene-learning-loop";
export * from "./schema/solene-memory-files";
export * from "./schema/solene-memory-retrieval";
export * from "./schema/solene-model-upgrade";
export * from "./schema/solene-morning-pulse";
export * from "./schema/solene-pipeline";
export * from "./schema/solene-plan-proposals";
export * from "./schema/solene-pre-call-decisions";
export * from "./schema/solene-session-tasks";
export * from "./schema/solene-speculations";
export * from "./schema/solene-token-economy";
export * from "./schema/soren-seo";
export * from "./schema/team-improvement";

// Wave A "Nothing lies" (founder ruling #12(c), 2026-07-29) — persisted
// feature state for services that previously ran on in-memory Maps:
// market watchlist entries/alerts + outreach A/B tests/outcomes. (The KYC
// request table lives in ./schema/compliance with its verification siblings.)
export * from "./schema/market-watchlist";
export * from "./schema/outreach-ab";

// The Evidence Fabric's one table (Master Audit BI13/BI14). EvidenceClaim is
// the atomic truth primitive: a source-backed assertion with provenance,
// observation time, freshness, rights and cost. The canonical "current answer"
// is a recomputable projection over these rows, produced by the deterministic
// policy in shared/evidence/claim.ts — not a column anything overwrites.
export * from "./schema/evidence";

// Decision Memory's one table (Master Audit BI20). A DecisionSnapshot freezes
// what was KNOWN when a consequential investment decision was made — resolved
// evidence with its claim ids, assumptions, alternatives, unknowns, actor and
// authority, and the Strategy Pack version in force. Immutable by contract:
// later evidence and later outcomes append context, they never rewrite it.
export * from "./schema/decision-snapshots";

// The consequential-action claim ledger (canonical law 8, BI74). One row per
// logical outward action under a unique (org, kind, key) index — the atomic
// claim that stops a retried job double-sending. Mutable operational state, NOT
// history: the immutable proof of an action is a receipt, a separate artifact.
export * from "./schema/outward-actions";

// The economics layer's one table (Master Audit BI12/BK24). A Scenario is a
// versioned, deterministic economic hypothesis: the engine that produced it,
// that engine's version, the verbatim inputs and the outputs. Immutable —
// re-running the maths inserts a new row; a stored scenario never changes.
export * from "./schema/scenarios";

// The learning layer's one table (Master Audit BI1/AA8). An Outcome records
// what ACTUALLY happened, referencing the DecisionSnapshot it graded. Variance
// is deliberately NOT a column — it is a pure projection over the scenario
// references the decision already froze (law 9: outcomes append, they do not
// rewrite history).
export * from "./schema/outcomes";

// The Reality Graph's first canonical object (Master Audit BI11/BI93). An
// Opportunity is a POTENTIAL action on a parcel — pre-commitment, where a Deal
// is the transaction process after commitment. Identity and lifecycle only: it
// owns no economics, because `scenarios`, `decision_snapshots` and `outcomes`
// already do. All three already accepted an `opportunity` subject that pointed
// at no table, and decisionStore.ts resolved that subject id AS a properties.id
// for want of anywhere else for it to point.
export * from "./schema/opportunity";

// VA task management and the org's SOP library (BLOCKERS B9, founder ruling
// 2026-08-13). The persistence layer `services/vaManagement.ts` declared as two
// unused string constants — `VA_TASKS_KEY` / `SOP_LIBRARY_KEY` — and never
// wrote. Tasks lived in `organizations.settings.va_tasks`, an array with no
// creator anywhere in the repo, which is why the metrics and audit-trail
// endpoints returned zeros that read as measurements.
export * from "./schema/va-tasks";
// DEFECT-0048 extraction, 2026-09-28: founder ad accounts, growth campaigns,
// ad creative bundles. Re-exported here so no import changes.
export * from "./schema/growth-marketing";
// DEFECT-0048 extraction batch, 2026-09-28.
export * from "./schema/comms-email";
export * from "./schema/deal-lifecycle";
export * from "./schema/autonomy-ops";
export * from "./schema/platform-runtime";
export * from "./schema/billing-platform";
export * from "./schema/crm-workspace";
export * from "./schema/parcel-data";
// W3 acquisition engine — creator revenue share (AcreOS's own money to
// creators; rules in shared/billing/creatorProgram.ts).
export * from "./schema/creators";
// CG-1 (2026-11-22): Cause Giving data foundation — 12 tables behind the
// `cause_giving` flag (seeded OFF); rules in shared/cause-giving/rules.ts.
export * from "./schema/cause-giving";
// County Supply Board (2026-12) — founder-only onboard workflow state
// (one row per county staged from the board; licence terms at go-live).
export * from "./schema/county-supply";
export * from "./schema/founder-intelligence";
export * from "./schema/sovereign-protocol";
export * from "./schema/subscription-analytics";
export * from "./schema/support-desk";
export * from "./schema/ops-workflow";
export * from "./schema/acquisition-intel";
export * from "./schema/documents-diligence";
export * from "./schema/direct-mail";
// DEFECT-0048 tie-break: hardening.ts also exports a type named SanctionsListEntry.
// While this declaration lived in the monolith, the local one shadowed that
// `export *`; two `export *` lines naming it make it ambiguous and drop it.
export type { SanctionsListEntry } from "./schema/founder-intelligence";

/**
 * COO Operations Ledger — append-only log of every COO/autopilot action.
 * No updates, no deletes. Corrections are new entries with parentId.
 * Synchronization point between COO (Muse) and founder dashboard autopilot.
 */
export const cooLedger = pgTable("coo_ledger", {
  id: serial("id").primaryKey(),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  actor: text("actor").notNull().default("coo"),
  actionType: text("action_type").notNull(),
  target: text("target"),
  reasoning: text("reasoning"),
  status: text("status").notNull().default("completed"),
  resultSummary: text("result_summary"),
  costUsd: numeric("cost_usd", { precision: 10, scale: 2 }),
  parentId: integer("parent_id"),
  metadata: jsonb("metadata"),
});

