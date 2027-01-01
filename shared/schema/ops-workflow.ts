/**
 * ops-workflow — extracted from the shared/schema.ts monolith on 2026-12-17
 * (DEFECT-0048, batch 3) and re-exported through that barrel, so every
 * `import { … } from "@shared/schema"` is unchanged. Theme: activity/audit logs, VA engine, notifications, tasks and workflow automation.
 * Sections, verbatim:
 *   - ACTIVITY LOG & AUDIT
 *   - VA REPLACEMENT ENGINE (Dirt Rich 2 Methodology)
 *   - NOTIFICATION PREFERENCES (15.2)
 *   - TASK MANAGEMENT SYSTEM (17.1, 17.2)
 *   - COMPLIANCE: AUDIT LOG (20.1)
 *   - NOTIFICATIONS SYSTEM (8.3)
 *   - WORKFLOW AUTOMATION
 *   - ENTITY COMMENTS (Section 11)
 *
 * Monolith tables are imported from "../schema" and used only lazily
 * (inside references(() => …) or a table's index callback); the barrel's
 * `export *` is hoisted, so this module evaluates before the monolith's body
 * and must never read one eagerly. Nothing in the monolith reads this
 * module's tables eagerly either.
 */
import { bigserial, boolean, date, index, integer, jsonb, numeric, pgTable, primaryKey, serial, text, timestamp, uniqueIndex, varchar } from "drizzle-orm/pg-core";
import { createInsertSchema } from "../db/createInsertSchema";
import { z } from "zod";
import { sql } from "drizzle-orm";
import { users } from "../models/auth";
import { leads, notes, organizations, properties, teamMembers, vaAgents } from "../schema";

// ============================================
// ACTIVITY LOG & AUDIT
// ============================================

export const activityLog = pgTable("activity_log", {
  id: serial("id").primaryKey(),
  organizationId: integer("organization_id").references(() => organizations.id).notNull(),
  
  // Who/What
  userId: text("user_id"),
  teamMemberId: integer("team_member_id").references(() => teamMembers.id),
  agentType: text("agent_type"),
  
  // Action
  action: text("action").notNull(), // created, updated, deleted, status_changed, etc.
  entityType: text("entity_type").notNull(), // lead, property, note, payment, etc.
  entityId: integer("entity_id").notNull(),
  
  // Details
  description: text("description"),
  changes: jsonb("changes"), // { field: { old: value, new: value } }
  metadata: jsonb("metadata"),
  
  createdAt: timestamp("created_at").defaultNow(),
});

// ============================================
// VA REPLACEMENT ENGINE (Dirt Rich 2 Methodology)
// ============================================

// Marketing Lists - imported lead lists for mail campaigns
export const marketingLists = pgTable("marketing_lists", {
  id: serial("id").primaryKey(),
  organizationId: integer("organization_id").references(() => organizations.id).notNull(),
  
  name: text("name").notNull(),
  source: text("source").notNull(), // datatree, propstream, county_records, custom
  status: text("status").notNull().default("pending"), // pending, processing, ready, scrubbed, archived
  
  totalRecords: integer("total_records").default(0),
  validRecords: integer("valid_records").default(0),
  duplicatesRemoved: integer("duplicates_removed").default(0),
  invalidAddresses: integer("invalid_addresses").default(0),
  
  filters: jsonb("filters").$type<{
    states?: string[];
    counties?: string[];
    acreageMin?: number;
    acreageMax?: number;
    priceMin?: number;
    priceMax?: number;
    zoning?: string[];
    ownerType?: string[]; // individual, llc, trust, estate
    yearsOwned?: number;
    taxDelinquent?: boolean;
  }>(),
  
  uploadedFileName: text("uploaded_file_name"),
  scrubSettings: jsonb("scrub_settings").$type<{
    removeDuplicates: boolean;
    validateAddresses: boolean;
    skipExistingLeads: boolean;
    enrichParcelData: boolean;
  }>(),
  
  processedAt: timestamp("processed_at"),
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
});

// Offer Batches - bulk offer generation with pricing matrix
export const offerBatches = pgTable("offer_batches", {
  id: serial("id").primaryKey(),
  organizationId: integer("organization_id").references(() => organizations.id).notNull(),
  
  name: text("name").notNull(),
  status: text("status").notNull().default("draft"), // draft, generating, ready, sent, archived
  
  // Pricing matrix
  pricingMatrix: jsonb("pricing_matrix").$type<{
    targetMargin: number; // e.g., 0.25 for 25% of market value
    minOfferAmount: number;
    maxOfferAmount: number;
    roundTo: number; // round to nearest $100, $500, $1000
    adjustments: {
      factor: string; // wetlands, flood_zone, road_access, utilities
      adjustment: number; // percentage to add/subtract
    }[];
  }>().notNull(),
  
  // Terms for seller financing offers
  termsConfig: jsonb("terms_config").$type<{
    downPaymentPercent: number;
    interestRate: number;
    termMonths: number;
    documentFee: number;
  }>(),
  
  // Source filters
  sourceListId: integer("source_list_id").references(() => marketingLists.id),
  leadFilters: jsonb("lead_filters").$type<{
    status?: string[];
    source?: string[];
    states?: string[];
    counties?: string[];
    acreageMin?: number;
    acreageMax?: number;
  }>(),
  
  totalOffers: integer("total_offers").default(0),
  offersGenerated: integer("offers_generated").default(0),
  offersSent: integer("offers_sent").default(0),
  offersAccepted: integer("offers_accepted").default(0),
  
  generatedAt: timestamp("generated_at"),
  sentAt: timestamp("sent_at"),
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
});

// Individual offers within a batch
export const offers = pgTable("offers", {
  id: serial("id").primaryKey(),
  organizationId: integer("organization_id").references(() => organizations.id).notNull(),
  batchId: integer("batch_id").references(() => offerBatches.id),
  leadId: integer("lead_id").references(() => leads.id),
  propertyId: integer("property_id").references(() => properties.id),
  
  status: text("status").notNull().default("draft"), // draft, approved, sent, viewed, accepted, rejected, expired, countered
  
  // Offer amounts
  cashOffer: numeric("cash_offer"),
  termsOffer: numeric("terms_offer"),
  downPayment: numeric("down_payment"),
  monthlyPayment: numeric("monthly_payment"),
  interestRate: numeric("interest_rate"),
  termMonths: integer("term_months"),
  
  // Calculated values
  estimatedMarketValue: numeric("estimated_market_value"),
  offerPercentage: numeric("offer_percentage"), // percentage of market value
  
  // Seller response
  counterOffer: numeric("counter_offer"),
  /**
   * The DecisionSnapshot that produced this offer, when one was recorded.
   *
   * Deliberately a plain integer with NO foreign key. `offers.organization_id`
   * does not cascade while `decision_snapshots.organization_id` does, so a real
   * FK would create a delete-ordering hazard: pruning a tenant would remove the
   * snapshots and then fail on the offers still pointing at them. The read path
   * resolves it through the org-scoped `getDecision`, so a stale or foreign id
   * simply yields nothing rather than leaking or crashing.
   *
   * Null is the normal state for every offer not drafted through the
   * fix-and-flip analyzer, and for one whose reasoning failed to record.
   */
  decisionSnapshotId: integer("decision_snapshot_id"),
  sellerNotes: text("seller_notes"),
  respondedAt: timestamp("responded_at"),
  
  // Tracking
  sentAt: timestamp("sent_at"),
  viewedAt: timestamp("viewed_at"),
  expiresAt: timestamp("expires_at"),
  
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
});

// Seller Communications - track all seller interactions
export const sellerCommunications = pgTable("seller_communications", {
  id: serial("id").primaryKey(),
  organizationId: integer("organization_id").references(() => organizations.id).notNull(),
  leadId: integer("lead_id").references(() => leads.id).notNull(),
  propertyId: integer("property_id").references(() => properties.id),
  offerId: integer("offer_id").references(() => offers.id),
  
  channel: text("channel").notNull(), // email, sms, call, mail, facebook
  direction: text("direction").notNull(), // inbound, outbound
  
  subject: text("subject"),
  content: text("content").notNull(),
  
  // For calls
  callDuration: integer("call_duration"), // seconds
  callNotes: text("call_notes"),
  callOutcome: text("call_outcome"), // interested, not_interested, callback, voicemail, wrong_number
  
  // For mail
  trackingNumber: text("tracking_number"),
  deliveryStatus: text("delivery_status"), // pending, sent, delivered, returned
  
  // Sentiment analysis
  sentiment: text("sentiment"), // positive, neutral, negative
  urgencyScore: integer("urgency_score"), // 1-10
  
  // AI-generated flag
  aiGenerated: boolean("ai_generated").default(false),
  aiAgentId: integer("ai_agent_id").references(() => vaAgents.id),
  
  createdAt: timestamp("created_at").defaultNow(),
});

// Ad Postings - multi-platform marketing ads
export const adPostings = pgTable("ad_postings", {
  id: serial("id").primaryKey(),
  organizationId: integer("organization_id").references(() => organizations.id).notNull(),
  propertyId: integer("property_id").references(() => properties.id).notNull(),
  
  platform: text("platform").notNull(), // facebook, craigslist, lands_of_america, land_watch, zillow, land_com
  status: text("status").notNull().default("draft"), // draft, scheduled, posted, active, expired, removed
  
  // Ad content
  title: text("title").notNull(),
  description: text("description").notNull(),
  headline: text("headline"),
  storyContent: text("story_content"), // Narrative story-style ad copy
  
  // Pricing
  listingPrice: numeric("listing_price").notNull(),
  termsPrice: numeric("terms_price"),
  downPayment: numeric("down_payment"),
  monthlyPayment: numeric("monthly_payment"),
  
  // Media
  imageUrls: text("image_urls").array(),
  videoUrl: text("video_url"),
  
  // Platform-specific
  externalListingId: text("external_listing_id"),
  externalUrl: text("external_url"),
  
  // Performance
  views: integer("views").default(0),
  inquiries: integer("inquiries").default(0),
  clicks: integer("clicks").default(0),
  
  // AI-generated
  aiGenerated: boolean("ai_generated").default(false),
  
  postedAt: timestamp("posted_at"),
  expiresAt: timestamp("expires_at"),
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
});

// Buyer Prequalifications - scoring and qualifying buyers
export const buyerPrequalifications = pgTable("buyer_prequalifications", {
  id: serial("id").primaryKey(),
  organizationId: integer("organization_id").references(() => organizations.id).notNull(),
  leadId: integer("lead_id").references(() => leads.id).notNull(),
  propertyId: integer("property_id").references(() => properties.id),
  
  status: text("status").notNull().default("pending"), // pending, qualified, disqualified, needs_info
  
  // Basic info
  intendedUse: text("intended_use"), // residential, recreation, investment, farming
  budgetMin: numeric("budget_min"),
  budgetMax: numeric("budget_max"),
  prefersCash: boolean("prefers_cash").default(false),
  prefersTerms: boolean("prefers_terms").default(false),
  
  // Financial qualification
  downPaymentAvailable: numeric("down_payment_available"),
  monthlyPaymentCapacity: numeric("monthly_payment_capacity"),
  employmentStatus: text("employment_status"), // employed, self_employed, retired, other
  creditRangeReported: text("credit_range_reported"), // excellent, good, fair, poor
  
  // Scoring
  qualificationScore: integer("qualification_score"), // 1-100
  scoreFactors: jsonb("score_factors").$type<{
    factor: string;
    score: number;
    notes: string;
  }[]>(),
  
  // Follow-up
  lastContactAt: timestamp("last_contact_at"),
  nextFollowUpAt: timestamp("next_follow_up_at"),
  followUpNotes: text("follow_up_notes"),
  
  // AI assessment
  aiAssessment: text("ai_assessment"),
  aiRecommendation: text("ai_recommendation"), // proceed, more_info, decline
  
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
});

// Collection Sequences - automated payment reminder sequences
export const collectionSequences = pgTable("collection_sequences", {
  id: serial("id").primaryKey(),
  organizationId: integer("organization_id").references(() => organizations.id).notNull(),
  
  name: text("name").notNull(),
  description: text("description"),
  isActive: boolean("is_active").default(true),
  isDefault: boolean("is_default").default(false),
  
  // Sequence steps
  steps: jsonb("steps").$type<{
    stepNumber: number;
    daysAfterDue: number; // negative = before due, positive = after due
    channel: "email" | "sms" | "call" | "mail";
    templateId?: number;
    subject?: string;
    content?: string;
    escalationLevel: "reminder" | "warning" | "urgent" | "final";
  }[]>().notNull(),
  
  // Automation settings
  autoStart: boolean("auto_start").default(true), // automatically start sequence when payment becomes overdue
  pauseOnPayment: boolean("pause_on_payment").default(true),
  pauseOnContact: boolean("pause_on_contact").default(false),
  
  // Metrics
  totalEnrolled: integer("total_enrolled").default(0),
  paymentsRecovered: integer("payments_recovered").default(0),
  totalRecoveredAmount: numeric("total_recovered_amount").default("0"),
  
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
});

// Collection enrollments - notes enrolled in collection sequences
export const collectionEnrollments = pgTable("collection_enrollments", {
  id: serial("id").primaryKey(),
  organizationId: integer("organization_id").references(() => organizations.id).notNull(),
  sequenceId: integer("sequence_id").references(() => collectionSequences.id).notNull(),
  noteId: integer("note_id").references(() => notes.id).notNull(),
  paymentId: integer("payment_id"), // specific overdue payment if applicable
  
  status: text("status").notNull().default("active"), // active, paused, completed, cancelled
  currentStep: integer("current_step").default(0),
  
  // Tracking
  startedAt: timestamp("started_at").notNull().defaultNow(),
  lastStepAt: timestamp("last_step_at"),
  nextStepAt: timestamp("next_step_at"),
  completedAt: timestamp("completed_at"),
  
  // Outcome
  outcome: text("outcome"), // paid, partial_paid, no_response, escalated, cancelled
  amountRecovered: numeric("amount_recovered").default("0"),
  
  // History
  stepHistory: jsonb("step_history").$type<{
    step: number;
    executedAt: string;
    channel: string;
    result: string;
  }[]>(),
  
  createdAt: timestamp("created_at").defaultNow(),
});

// County Research Cache - cached research results for counties
export const countyResearch = pgTable("county_research", {
  id: serial("id").primaryKey(),
  
  state: text("state").notNull(),
  county: text("county").notNull(),
  
  // Contact info
  assessorPhone: text("assessor_phone"),
  assessorEmail: text("assessor_email"),
  assessorWebsite: text("assessor_website"),
  recorderPhone: text("recorder_phone"),
  recorderEmail: text("recorder_email"),
  recorderWebsite: text("recorder_website"),
  treasurerPhone: text("treasurer_phone"),
  treasurerEmail: text("treasurer_email"),
  treasurerWebsite: text("treasurer_website"),
  
  // GIS info
  gisPortalUrl: text("gis_portal_url"),
  gisApiEndpoint: text("gis_api_endpoint"),
  hasOnlineMaps: boolean("has_online_maps").default(false),
  
  // Fees and processes
  transferTax: numeric("transfer_tax"),
  recordingFee: numeric("recording_fee"),
  titleSearchCost: numeric("title_search_cost"),
  closingProcess: text("closing_process"),
  
  // Market data
  medianLandPrice: numeric("median_land_price"),
  avgDaysOnMarket: integer("avg_days_on_market"),
  salesVolumeLast12Mo: integer("sales_volume_last_12mo"),
  
  // AI-gathered insights
  marketNotes: text("market_notes"),
  investorFriendly: boolean("investor_friendly"),
  competitionLevel: text("competition_level"), // low, medium, high
  
  // Freshness
  lastUpdatedAt: timestamp("last_updated_at").defaultNow(),
  dataSource: text("data_source"), // manual, ai_research, api
  
  createdAt: timestamp("created_at").defaultNow(),
});

// Insert schemas for VA Replacement Engine tables
export const insertMarketingListSchema = createInsertSchema(marketingLists).omit({ id: true, createdAt: true, updatedAt: true });
export const insertOfferBatchSchema = createInsertSchema(offerBatches).omit({ id: true, createdAt: true, updatedAt: true });
export const insertOfferSchema = createInsertSchema(offers).omit({ id: true, createdAt: true, updatedAt: true });
export const insertSellerCommunicationSchema = createInsertSchema(sellerCommunications).omit({ id: true, createdAt: true });
export const insertAdPostingSchema = createInsertSchema(adPostings).omit({ id: true, createdAt: true, updatedAt: true });
export const insertBuyerPrequalificationSchema = createInsertSchema(buyerPrequalifications).omit({ id: true, createdAt: true, updatedAt: true });
export const insertCollectionSequenceSchema = createInsertSchema(collectionSequences).omit({ id: true, createdAt: true, updatedAt: true });
export const insertCollectionEnrollmentSchema = createInsertSchema(collectionEnrollments).omit({ id: true, createdAt: true });
export const insertCountyResearchSchema = createInsertSchema(countyResearch).omit({ id: true, createdAt: true });

// Type exports for VA Replacement Engine
export type MarketingList = typeof marketingLists.$inferSelect;
export type InsertMarketingList = z.infer<typeof insertMarketingListSchema>;

export type OfferBatch = typeof offerBatches.$inferSelect;
export type InsertOfferBatch = z.infer<typeof insertOfferBatchSchema>;

export type Offer = typeof offers.$inferSelect;
export type InsertOffer = z.infer<typeof insertOfferSchema>;

export type SellerCommunication = typeof sellerCommunications.$inferSelect;
export type InsertSellerCommunication = z.infer<typeof insertSellerCommunicationSchema>;

export type AdPosting = typeof adPostings.$inferSelect;
export type InsertAdPosting = z.infer<typeof insertAdPostingSchema>;

export type BuyerPrequalification = typeof buyerPrequalifications.$inferSelect;
export type InsertBuyerPrequalification = z.infer<typeof insertBuyerPrequalificationSchema>;

export type CollectionSequence = typeof collectionSequences.$inferSelect;
export type InsertCollectionSequence = z.infer<typeof insertCollectionSequenceSchema>;

export type CollectionEnrollment = typeof collectionEnrollments.$inferSelect;
export type InsertCollectionEnrollment = z.infer<typeof insertCollectionEnrollmentSchema>;

export type CountyResearch = typeof countyResearch.$inferSelect;
export type InsertCountyResearch = z.infer<typeof insertCountyResearchSchema>;

// ============================================
// NOTIFICATION PREFERENCES (15.2)
// ============================================

export const NOTIFICATION_EVENT_TYPES = [
  "lead_created",
  "lead_updated", 
  "lead_stage_changed",
  "property_created",
  "property_updated",
  "deal_created",
  "deal_updated",
  "deal_stage_changed",
  "payment_received",
  "payment_overdue",
  "campaign_started",
  "campaign_completed",
  "email_sent",
  "sms_sent",
  "mail_sent",
] as const;

export type NotificationEventType = typeof NOTIFICATION_EVENT_TYPES[number];

export const notificationPreferences = pgTable("notification_preferences", {
  id: serial("id").primaryKey(),
  userId: text("user_id").notNull(),
  organizationId: integer("organization_id").references(() => organizations.id).notNull(),
  eventType: text("event_type").notNull(), // One of NOTIFICATION_EVENT_TYPES
  emailEnabled: boolean("email_enabled").default(true),
  pushEnabled: boolean("push_enabled").default(false),
  inAppEnabled: boolean("in_app_enabled").default(true),
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
});

export const insertNotificationPreferenceSchema = createInsertSchema(notificationPreferences).omit({
  id: true,
  createdAt: true,
  updatedAt: true,
});

export type NotificationPreference = typeof notificationPreferences.$inferSelect;
export type InsertNotificationPreference = z.infer<typeof insertNotificationPreferenceSchema>;

// ============================================
// TASK MANAGEMENT SYSTEM (17.1, 17.2)
// ============================================

// Priority levels for tasks
export const TASK_PRIORITIES = ["low", "medium", "high", "urgent"] as const;
export type TaskPriority = typeof TASK_PRIORITIES[number];

// Status values for tasks
export const TASK_STATUSES = ["pending", "in_progress", "completed", "cancelled"] as const;
export type TaskStatus = typeof TASK_STATUSES[number];

// Entity types that tasks can be linked to
export const TASK_ENTITY_TYPES = ["lead", "property", "deal", "none"] as const;
export type TaskEntityType = typeof TASK_ENTITY_TYPES[number];

// Recurrence rules for recurring tasks
export const TASK_RECURRENCE_RULES = ["daily", "weekly", "monthly", "yearly"] as const;
export type TaskRecurrenceRule = typeof TASK_RECURRENCE_RULES[number];

// Tasks table
export const tasks = pgTable("tasks", {
  id: serial("id").primaryKey(),
  organizationId: integer("organization_id").references(() => organizations.id).notNull(),
  
  // Core task fields
  title: text("title").notNull(),
  description: text("description"),
  dueDate: timestamp("due_date"),
  priority: text("priority").notNull().default("medium"), // low, medium, high, urgent
  status: text("status").notNull().default("pending"), // pending, in_progress, completed, cancelled
  
  // Assignment
  assignedTo: integer("assigned_to").references(() => teamMembers.id),
  createdBy: text("created_by").notNull(), // User ID who created the task
  
  // Entity linking (optional)
  entityType: text("entity_type").notNull().default("none"), // lead, property, deal, none
  entityId: integer("entity_id"), // ID of the linked entity
  
  // Recurring task fields (17.2)
  isRecurring: boolean("is_recurring").default(false),
  recurrenceRule: text("recurrence_rule"), // daily, weekly, monthly, yearly
  nextOccurrence: timestamp("next_occurrence"),
  parentTaskId: integer("parent_task_id"), // Reference to the original recurring task
  
  // Timestamps
  completedAt: timestamp("completed_at"),
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
});

// Insert schema
export const insertTaskSchema = createInsertSchema(tasks).omit({
  id: true,
  createdAt: true,
  updatedAt: true,
  completedAt: true,
});

// Types
export type Task = typeof tasks.$inferSelect;
export type InsertTask = z.infer<typeof insertTaskSchema>;

// ============================================
// COMPLIANCE: AUDIT LOG (20.1)
// ============================================

// ─── Production deploy ledger (Kareem §5, SOC 2 CC8.1) ───────────────────────
// Every prod deploy lands a row here, recording GIT_SHA, actor, PR ID,
// timestamp, and the GitHub workflow run URL. The deploy workflow POSTs to
// /api/admin/deployments after a successful flyctl deploy; the endpoint is
// authenticated by a deploy-bot token from the workflow environment.
// Auditors can pull `SELECT * FROM deployments ORDER BY deployed_at DESC`
// and tie every production change back to a PR + approver in GitHub.
export const deployments = pgTable("deployments", {
  id: serial("id").primaryKey(),
  gitSha: text("git_sha").notNull(),
  prNumber: integer("pr_number"),
  approvedBy: text("approved_by"),
  deployedBy: text("deployed_by").notNull(),
  workflowRunUrl: text("workflow_run_url"),
  flyMachineIds: text("fly_machine_ids"),
  environment: text("environment").notNull().default("production"),
  status: text("status").notNull().default("success"),
  rollbackOfDeploymentId: integer("rollback_of_deployment_id"),
  deployedAt: timestamp("deployed_at").notNull().defaultNow(),
  notes: text("notes"),
}, (table) => ({
  byGitSha: index("deployments_git_sha_idx").on(table.gitSha),
  byDeployedAt: index("deployments_deployed_at_idx").on(table.deployedAt),
}));

export type Deployment = typeof deployments.$inferSelect;
export type InsertDeployment = typeof deployments.$inferInsert;

// ─── DR drill ledger (Kareem §7, SOC 2 A1.2) ─────────────────────────────────
// Quarterly DR drill measurements per docs/runbooks/dr-drill-quarterly.md.
// Surfaces on /api/jobs/health as a staleness check so the founder sees a
// red badge if the last drill is > 100 days old.
export const drDrills = pgTable("dr_drills", {
  id: serial("id").primaryKey(),
  ranAt: timestamp("ran_at").notNull().defaultNow(),
  ranBy: text("ran_by").notNull(),
  snapshotAgeHours: integer("snapshot_age_hours"),
  restoreMinutes: integer("restore_minutes"),
  bootMinutes: integer("boot_minutes"),
  syntheticCheckMinutes: integer("synthetic_check_minutes"),
  dataVerifyMinutes: integer("data_verify_minutes"),
  totalRtoMinutes: integer("total_rto_minutes").notNull(),
  passedRtoTarget: boolean("passed_rto_target").notNull().default(false),
  whatWentWrong: text("what_went_wrong"),
  whatsFlaky: text("whats_flaky"),
  actionItems: text("action_items"),
  postmortemRef: text("postmortem_ref"),
}, (table) => ({
  byRanAt: index("dr_drills_ran_at_idx").on(table.ranAt),
}));

export type DrDrill = typeof drDrills.$inferSelect;
export type InsertDrDrill = typeof drDrills.$inferInsert;

// ─── Audit-log integrity (Kareem §1, SOC 2 CC7.2 / CC7.3) ────────────────────
// Every row is SHA-256 chained to the previous row in the same organization.
// Tamper-evident: an auditor can replay the chain (or hit
// /api/admin/audit-log/verify) and detect any UPDATE, DELETE, or out-of-band
// INSERT. The chain is per-organizationId so a single bad-tenant insert
// cannot invalidate the chain for another tenant. Genesis row's prev_hash is
// the literal string 'GENESIS' (rather than NULL) so the hash function has a
// deterministic input even for the first row.
export const auditLog = pgTable("audit_log", {
  id: serial("id").primaryKey(),
  organizationId: integer("organization_id").references(() => organizations.id).notNull(),
  userId: text("user_id"), // Replit user ID or null for system actions
  action: text("action").notNull(), // create, update, delete, login, export, import, etc.
  entityType: text("entity_type").notNull(), // lead, property, deal, note, campaign, etc.
  entityId: integer("entity_id"), // ID of the affected entity
  changes: jsonb("changes").$type<{
    before?: Record<string, any>;
    after?: Record<string, any>;
    fields?: string[];
  }>(),
  ipAddress: text("ip_address"),
  userAgent: text("user_agent"),
  metadata: jsonb("metadata").$type<Record<string, any>>(), // Additional context
  createdAt: timestamp("created_at").defaultNow(),
  // SHA-256 chain — computed server-side by createAuditLogEntry(). prev_hash
  // is the hash of the previous row for this org (or 'GENESIS'). row_hash is
  // SHA-256(prev_hash || canonicalJSON({id,action,actor,target,payload,ts})).
  // Both columns are nullable for backfill ergonomics; new inserts always
  // populate them. The migration that adds these columns ships a Postgres
  // trigger preventing UPDATE/DELETE on rows where row_hash IS NOT NULL.
  prevHash: text("prev_hash"),
  rowHash: text("row_hash"),
}, (table) => ({
  byOrgId: index("audit_log_org_id_idx").on(table.organizationId, table.id),
}));

// Simulated actions — every time SIMULATION_MODE short-circuits a real
// external side effect (Stripe charge, Lob mail, Twilio SMS, SendGrid
// email, paid AI call), a row lands here. Lets the founder-testing
// suite verify "did the system decide to spend $X?" without the
// actual $X leaving the building.
export const simulatedActions = pgTable("simulated_actions", {
  id: serial("id").primaryKey(),
  organizationId: integer("organization_id").references(() => organizations.id, { onDelete: "cascade" }),
  category: text("category").notNull(), // stripe | lob | sms | email | ai_paid | webhook_outbound | billing_mutation
  action: text("action").notNull(), // e.g. "subscriptions.create", "postcards.create"
  payload: jsonb("payload").$type<Record<string, any>>(),
  simulatedId: text("simulated_id").notNull().unique(), // sim_<ts>_<rand>
  createdAt: timestamp("created_at").defaultNow().notNull(),
});

// Insert schema
export const insertAuditLogSchema = createInsertSchema(auditLog).omit({
  id: true,
  createdAt: true,
});

// Types
export type AuditLogEntry = typeof auditLog.$inferSelect;
export type InsertAuditLog = z.infer<typeof insertAuditLogSchema>;

// Lens 13 / Kareem §1: audit-log purge sealing ledger. Every purgeOldAuditLogs
// call writes one row here (cumulative-hash record) + one sealing row into
// audit_log itself, then deletes the underlying rows. The chain verifier
// consults this table to tell documented purges from tampering.
export const auditLogPurges = pgTable("audit_log_purges", {
  id: serial("id").primaryKey(),
  organizationId: integer("organization_id").references(() => organizations.id, { onDelete: "cascade" }).notNull(),
  purgedBefore: timestamp("purged_before").notNull(),
  purgeStartedAt: timestamp("purge_started_at").defaultNow().notNull(),
  purgeCompletedAt: timestamp("purge_completed_at"),
  purgedCount: integer("purged_count").default(0).notNull(),
  // row_hash of the most recent purged row, or null if none were chained.
  lastPurgedRowHash: text("last_purged_row_hash"),
  // SHA-256(row_hash[0] || '\n' || row_hash[1] || '\n' || …) in id order.
  sealingHash: text("sealing_hash"),
  // The audit_log row this purge wrote to document the discontinuity.
  sealingAuditLogId: integer("sealing_audit_log_id"),
  actorUserId: text("actor_user_id"),
  metadata: jsonb("metadata").$type<Record<string, unknown>>().default({}).notNull(),
}, (table) => ({
  byOrgStartedAt: index("audit_log_purges_org_idx").on(table.organizationId, table.purgeStartedAt),
  bySealing: index("audit_log_purges_sealing_idx").on(table.sealingAuditLogId),
}));

export type AuditLogPurge = typeof auditLogPurges.$inferSelect;
export type InsertAuditLogPurge = typeof auditLogPurges.$inferInsert;

// ─── Coriander §1: Recovery-console audit events ────────────────────────────
// Platform-wide append-only event log for high-risk admin recovery actions
// (2FA reset, session revoke, autopay freeze, ownership transfer, password-
// reset link). Distinct from the org-scoped audit_log table because some
// targets have no owning org (cross-org ownership transfers, account-wide
// 2FA resets). Retention: 7 years; never deleted.
export const auditEvents = pgTable("audit_events", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  // Beatrice / compliance-debt §2 — monotonic ordering key for the GLOBAL
  // hash chain. audit_events is intentionally org-less (cross-org targets:
  // account-wide 2FA resets, ownership transfers), so unlike audit_log its
  // chain is a single global sequence rather than per-org. The UUID PK is
  // random and cannot order the chain, so `seq` (bigserial) gives the chain
  // walker a deterministic total order. NOT part of the canonical hash payload.
  seq: bigserial("seq", { mode: "number" }),
  actorUserId: text("actor_user_id"),
  actorEmail: text("actor_email"),
  action: text("action").notNull(),
  targetType: text("target_type").notNull(),
  targetId: text("target_id").notNull(),
  justification: text("justification"),
  metadata: jsonb("metadata").$type<Record<string, any>>(),
  ip: text("ip"),
  userAgent: text("user_agent"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  // Beatrice / compliance-debt §2 — SHA-256 hash chain extending the audit_log
  // tamper-evidence scheme to the crown-jewel events (login, MFA-disable,
  // ownership-transfer, refunds, DSAR-erasure). prev_hash is the previous
  // chained row's row_hash (global order by `seq`), or 'GENESIS'. row_hash =
  // SHA-256(prev_hash || '\n' || canonical(payload)). Computed BEFORE insert
  // (see server/utils/auditEventsChain.ts) because audit_events already carries
  // a blanket append-only UPDATE-deny trigger (migration 0049) — we cannot use
  // audit_log's insert-then-update pattern here, so the row is inserted
  // already-chained in a single statement. Nullable for backfill of pre-chain
  // rows. TAMPER-EVIDENCE, not legal proof.
  prevHash: text("prev_hash"),
  rowHash: text("row_hash"),
}, (table) => [
  index("idx_audit_events_actor").on(table.actorUserId),
  index("idx_audit_events_target").on(table.targetType, table.targetId),
  index("idx_audit_events_action").on(table.action),
  index("idx_audit_events_created_at").on(table.createdAt),
  // P1-15 (Phase 3 Week 7-8) — Coriander recovery-console views filter by
  // action and order by created_at DESC. Migration: 0045_index_audit.sql.
  index("audit_events_action_created_idx").on(table.action, table.createdAt),
  // Beatrice / compliance-debt §2 — chain walker reads the latest chained row
  // (max seq where row_hash IS NOT NULL) and walks ascending by seq.
  index("audit_events_seq_chain_idx").on(table.seq),
]);

export type AuditEvent = typeof auditEvents.$inferSelect;
export type InsertAuditEvent = typeof auditEvents.$inferInsert;

// ─── Tahoe / Beatrice: customer-visible security activity log ───────────────
// A per-org, customer-READABLE log of security- and data-significant events:
// logins, data exports, member invite/remove, role changes, billing changes,
// subscription pause/cancel, API-key issuance. Distinct from:
//   - audit_log     (entity CRUD, hash-chained, surfaced to the customer's
//                    compliance tab as a per-record change history)
//   - audit_events  (founder/recovery-console internal forensic log, 7-yr)
// This table is the "Security activity" view the customer sees in Settings.
// It is org-scoped (every row carries organization_id), append-only by
// convention (we never UPDATE/DELETE from app code), and its `metadata` is
// always written through redactByClassification() so PII / financial values
// are labelled rather than stored in the clear.
export const customerAuditLog = pgTable("customer_audit_log", {
  id: serial("id").primaryKey(),
  organizationId: integer("organization_id")
    .references(() => organizations.id, { onDelete: "cascade" })
    .notNull(),
  // The user who performed the action (Clerk/Replit user id) or null for
  // system-initiated events (e.g. a Stripe-webhook-confirmed cancellation).
  actorUserId: text("actor_user_id"),
  actorEmail: text("actor_email"),
  // Dot-namespaced, mirrors CustomerAuditActions in server/utils/customerAudit.ts
  // e.g. "auth.login", "member.invited", "billing.autopay_toggled".
  action: text("action").notNull(),
  // Short, customer-facing category for grouping/filtering in the UI.
  category: text("category").notNull(), // auth | members | billing | data | security
  // Optional human-readable target descriptor, e.g. invited member email.
  targetLabel: text("target_label"),
  // Class-labelled metadata — written via redactByClassification(..,{label:true}).
  metadata: jsonb("metadata").$type<Record<string, unknown>>().default({}).notNull(),
  ipAddress: text("ip_address"),
  userAgent: text("user_agent"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
}, (table) => ({
  // Org-leading composite index — customer view filters by org and orders by
  // recency (check-org-leading-index.mjs requires org as the leading column).
  byOrgCreated: index("customer_audit_log_org_created_idx").on(
    table.organizationId,
    table.createdAt,
  ),
  byOrgCategory: index("customer_audit_log_org_category_idx").on(
    table.organizationId,
    table.category,
  ),
}));

export const insertCustomerAuditLogSchema = createInsertSchema(customerAuditLog).omit({
  id: true,
  createdAt: true,
});

export type CustomerAuditLogEntry = typeof customerAuditLog.$inferSelect;
export type InsertCustomerAuditLog = z.infer<typeof insertCustomerAuditLogSchema>;

// ─── Phase 3 Week 11: GDPR/CCPA Data Subject Access Requests ──────────────
// Public DSAR intake; rows are operator-driven post-receipt. Customers can
// request access, erasure, portability, or rectification. Founder reviews
// each request, runs identity verification (email-loop), and either fulfils
// (data fan-out) or denies (with documented reason).
export const dsarRequests = pgTable("dsar_requests", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  requestType: text("request_type").notNull(), // access | erasure | portability | rectification
  email: text("email").notNull(),
  fullName: text("full_name").notNull(),
  organizationId: integer("organization_id").references(() => organizations.id, { onDelete: "set null" }),
  organization: text("organization"),
  justification: text("justification"),
  status: text("status").notNull().default("pending"), // pending | verified | fulfilling | completed | denied
  verificationToken: text("verification_token"),
  verifiedAt: timestamp("verified_at", { withTimezone: true }),
  completedAt: timestamp("completed_at", { withTimezone: true }),
  deniedReason: text("denied_reason"),
  ip: text("ip"),
  userAgent: text("user_agent"),
  metadata: jsonb("metadata").$type<Record<string, any>>().default({}),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  index("idx_dsar_requests_email").on(table.email),
  index("idx_dsar_requests_status").on(table.status),
  index("idx_dsar_requests_created_at").on(table.createdAt),
  index("idx_dsar_requests_org").on(table.organizationId),
]);

export type DsarRequest = typeof dsarRequests.$inferSelect;
export type InsertDsarRequest = typeof dsarRequests.$inferInsert;

export const DSAR_REQUEST_TYPES = ["access", "erasure", "portability", "rectification"] as const;
export type DsarRequestType = typeof DSAR_REQUEST_TYPES[number];

export const DSAR_STATUSES = ["pending", "verified", "fulfilling", "completed", "denied"] as const;
export type DsarStatus = typeof DSAR_STATUSES[number];

// ─── Phase 3 Week 11: Legal-Hold Mechanism (Saskia, Lazlo, Margolis) ──────
// FRCP 37(e) — when litigation is reasonably anticipated, automatic retention
// must NOT delete potentially-relevant data. legal_holds is the authoritative
// record of which orgs / leads / properties / users are frozen against delete.
//
// A hold is "active" when status='active' AND releasedAt IS NULL. Every
// retention sweep + every db.delete() of a covered resource type calls
// `assertNotUnderLegalHold` from server/services/legalHold.ts.
export const legalHolds = pgTable("legal_holds", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  organizationId: integer("organization_id").notNull().references(() => organizations.id, { onDelete: "restrict" }),
  caseRef: text("case_ref").notNull(),                        // court docket # / matter # / internal ticket
  scope: text("scope").notNull(),                              // org_wide | lead_specific | property_specific | user_specific
  scopeIds: text("scope_ids").array().notNull().default(sql`'{}'::text[]`),
  placedAt: timestamp("placed_at", { withTimezone: true }).notNull().defaultNow(),
  placedBy: varchar("placed_by").references(() => users.id, { onDelete: "set null" }),
  releasedAt: timestamp("released_at", { withTimezone: true }),
  releaseReason: text("release_reason"),
  notes: text("notes"),
  status: text("status").notNull().default("active"),          // active | released
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  index("idx_legal_holds_org_active").on(table.organizationId).where(sql`${table.status} = 'active'`),
  index("idx_legal_holds_status").on(table.status),
  index("idx_legal_holds_placed_at").on(table.placedAt),
  index("idx_legal_holds_case_ref").on(table.caseRef),
]);

export type LegalHold = typeof legalHolds.$inferSelect;
export type InsertLegalHold = typeof legalHolds.$inferInsert;

export const LEGAL_HOLD_SCOPES = ["org_wide", "lead_specific", "property_specific", "user_specific"] as const;
export type LegalHoldScope = typeof LEGAL_HOLD_SCOPES[number];

export const LEGAL_HOLD_STATUSES = ["active", "released"] as const;
export type LegalHoldStatus = typeof LEGAL_HOLD_STATUSES[number];

// "tenant": a rental tenant (DSAR erasure). No tenant-specific scope exists, so
// only an org_wide hold covers one (server/services/legalHold.ts scopeForResourceType).
export const LEGAL_HOLD_RESOURCE_TYPES = ["lead", "property", "user", "deal", "audit_log", "communication", "tenant"] as const;
export type LegalHoldResourceType = typeof LEGAL_HOLD_RESOURCE_TYPES[number];

// ─── Phase 3 Week 11: Data Processing Agreements (sub-processor registry) ──
// Every external vendor that ever touches customer data lives here. The
// founder maintains negotiation status; vendor outreach is a manual
// workstream tracked in the /founder/sub-processors UI.
export const dataProcessingAgreements = pgTable("data_processing_agreements", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  vendorName: text("vendor_name").notNull().unique(),
  status: text("status").notNull().default("pending"), // pending | negotiating | signed | expired
  signedDate: date("signed_date"),
  expiresAt: date("expires_at"),
  contactEmail: text("contact_email"),
  scope: text("scope"),
  evidenceUrl: text("evidence_url"),
  notes: text("notes"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  index("idx_dpa_status").on(table.status),
]);

export type DataProcessingAgreement = typeof dataProcessingAgreements.$inferSelect;
export type InsertDataProcessingAgreement = typeof dataProcessingAgreements.$inferInsert;

export const DPA_STATUSES = ["pending", "negotiating", "signed", "expired"] as const;
export type DpaStatus = typeof DPA_STATUSES[number];

// ─── Pillar D / D9 — incident tracking ────────────────────────────────────
//
// Every SEV-1 / SEV-2 incident gets a row here. The post-mortem template
// in /docs/runbooks/_postmortem-template.md drives the long-form write-up;
// this table is the structured index that the founder dashboard reads to
// surface trend, MTTR, and root-cause-category distributions over time.
export const incidents = pgTable("incidents", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  severity: text("severity").notNull(),          // SEV-1 | SEV-2 | SEV-3 | SEV-4
  title: text("title").notNull(),
  summary: text("summary").notNull(),
  status: text("status").notNull().default("open"), // open | mitigated | resolved | post_mortem_done
  startedAt: timestamp("started_at", { withTimezone: true }).notNull(),
  detectedAt: timestamp("detected_at", { withTimezone: true }),
  mitigatedAt: timestamp("mitigated_at", { withTimezone: true }),
  resolvedAt: timestamp("resolved_at", { withTimezone: true }),
  detectionSource: text("detection_source"),     // sentry | customer | monitor | internal
  rootCauseCategory: text("root_cause_category"), // db | auth | provider | code | config | dep | infra | other
  rootCauseSummary: text("root_cause_summary"),
  impactSummary: text("impact_summary"),         // customer-visible description
  affectedOrgCount: integer("affected_org_count"),
  estimatedRevenueImpactCents: integer("estimated_revenue_impact_cents"),
  // Post-mortem fields populated after resolution
  postMortemUrl: text("post_mortem_url"),
  lessonsLearned: text("lessons_learned"),
  followupActions: jsonb("followup_actions").$type<Array<{ owner: string; description: string; dueBy?: string; done?: boolean }>>(),
  // Operational
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  createdBy: text("created_by"),
}, (table) => [
  index("incidents_severity_idx").on(table.severity),
  index("incidents_status_idx").on(table.status),
  index("incidents_started_at_idx").on(table.startedAt),
]);
export const insertIncidentSchema = createInsertSchema(incidents).omit({
  id: true,
  createdAt: true,
  updatedAt: true,
});
export type Incident = typeof incidents.$inferSelect;
export type InsertIncident = z.infer<typeof insertIncidentSchema>;

export const INCIDENT_SEVERITIES = ["SEV-1", "SEV-2", "SEV-3", "SEV-4"] as const;
export const INCIDENT_STATUSES = ["open", "mitigated", "resolved", "post_mortem_done"] as const;
export type IncidentSeverity = typeof INCIDENT_SEVERITIES[number];
export type IncidentStatus = typeof INCIDENT_STATUSES[number];

// ─── Pillar E / E5 — Lifecycle events firehose ────────────────────────────
//
// Unified journal of every customer-lifecycle signal — activation,
// onboarding, churn risk transitions, NPS responses, subscription
// state, expansion triggers, etc. Wraps the existing scattered tables
// (activationEvents, retentionEvents, subscriptionHistory, etc.) into
// one append-only stream so cohort + LTV + journey reasoning is a single
// SQL surface instead of five.
//
// Writers use recordLifecycleEvent() (services/lifecycleEvents.ts).
// Backfill from the existing tables is in scripts/backfill-lifecycle-events.ts.
export const lifecycleEvents = pgTable("lifecycle_events", {
  id: serial("id").primaryKey(),
  organizationId: integer("organization_id").references(() => organizations.id, { onDelete: "cascade" }),
  userId: text("user_id"),
  // Canonical event types. New ones can be added freely; queries should
  // match by prefix (e.g. "trial.*") when grouping.
  eventType: text("event_type").notNull(),
  // Lightweight stage label for funnel visualization.
  stage: text("stage"), // signup | onboarding | activation | engagement | expansion | risk | churn | reactivation
  // Free-form metadata: source signal, dollar amounts, attribution context.
  metadata: jsonb("metadata").$type<Record<string, unknown>>().default({}),
  // Originating table — handy when reverse-mapping a firehose row back
  // to its canonical record. Null if the event is firehose-native.
  sourceTable: text("source_table"),
  sourceId: text("source_id"),
  occurredAt: timestamp("occurred_at", { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  index("lifecycle_events_org_occurred_idx").on(table.organizationId, table.occurredAt),
  index("lifecycle_events_event_type_idx").on(table.eventType),
  index("lifecycle_events_stage_idx").on(table.stage),
  index("lifecycle_events_occurred_idx").on(table.occurredAt),
]);
export const insertLifecycleEventSchema = createInsertSchema(lifecycleEvents).omit({
  id: true,
  occurredAt: true,
});
export type LifecycleEvent = typeof lifecycleEvents.$inferSelect;
export type InsertLifecycleEvent = z.infer<typeof insertLifecycleEventSchema>;

export const LIFECYCLE_STAGES = [
  "signup",
  "onboarding",
  "activation",
  "engagement",
  "expansion",
  "risk",
  "churn",
  "reactivation",
] as const;
export type LifecycleStage = typeof LIFECYCLE_STAGES[number];

// ─── Pillar E / E4 + E9 — Customer health score ──────────────────────────
//
// Distinct from churn_risk_scores. Churn risk asks "how likely to leave?";
// health asks "how much value is this customer extracting?" An org can
// have low churn risk AND low health (uses the product just enough to
// not churn) — that's the silent-disengaged segment we miss otherwise.
//
// Score breakdown (0–100, higher is healthier):
//   usage_velocity      0–25  — events per week trend (+/-)
//   feature_breadth     0–25  — # of distinct modules with data
//   nps_signal          0–20  — most-recent NPS bucket (promoter/passive/detractor)
//   data_quality        0–15  — % of records with complete required fields
//   pax_engagement      0–15  — Pax conversations or nudges accepted in last 30d
export const customerHealthScores = pgTable("customer_health_scores", {
  id: serial("id").primaryKey(),
  organizationId: integer("organization_id").references(() => organizations.id, { onDelete: "cascade" }).notNull(),
  score: integer("score").notNull(),                       // 0–100
  band: text("band").notNull(),                            // healthy | watch | silent_disengaged | struggling
  usageVelocityPoints: integer("usage_velocity_points").notNull(),
  featureBreadthPoints: integer("feature_breadth_points").notNull(),
  npsSignalPoints: integer("nps_signal_points").notNull(),
  dataQualityPoints: integer("data_quality_points").notNull(),
  paxEngagementPoints: integer("pax_engagement_points").notNull(),
  signals: jsonb("signals").$type<Record<string, unknown>>().default({}),
  calculatedAt: timestamp("calculated_at", { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  index("customer_health_org_idx").on(table.organizationId),
  index("customer_health_band_idx").on(table.band),
  index("customer_health_calc_idx").on(table.calculatedAt),
]);
export const insertCustomerHealthScoreSchema = createInsertSchema(customerHealthScores).omit({
  id: true,
  calculatedAt: true,
});
export type CustomerHealthScore = typeof customerHealthScores.$inferSelect;
export type InsertCustomerHealthScore = z.infer<typeof insertCustomerHealthScoreSchema>;

export const HEALTH_BANDS = ["healthy", "watch", "silent_disengaged", "struggling"] as const;
export type HealthBand = typeof HEALTH_BANDS[number];

// ─── Phase 3 Week 14: Activation + retention telemetry ────────────────────
// (Yuna §8, Konstantin §2). activation_events is the load-bearing table —
// the first occurrence of a canonical event per organisation drives the
// /founder/activation funnel. retention_events, cohort_assignments, and
// churn_reasons are the v0 retention scaffolding.

// Canonical activation events. recordActivationEvent() is idempotent on
// (organizationId, eventName) so the FIRST occurrence wins. Onboarding step
// transitions use the `onboarding_step_${n}_entered` and
// `onboarding_step_${n}_completed` patterns (see onboardingStepEnteredEvent()
// + onboardingStepCompletedEvent() helpers in server/services/activation.ts).
// Per-step bail rate = orgs with `_entered` AND NOT `_completed` for step N.
// Drives the C.2 onboarding-v2 redesign revisit trigger.
export const ACTIVATION_EVENTS = [
  "org_created",
  "first_lead_added",
  "first_property_added",
  "first_letter_sent",
  "first_offer_made",
  "first_deal_closed",
  "first_payment_processed",
  "first_borrower_payment_received",
  "first_1099_generated",
  "first_team_member_invited",
  "onboarding_path_selected",
  // Lenore §1 — value-event telemetry expansion (Lens 5). The 7 below
  // measure first true "aha" moments inside the actual workflows. They
  // are the leading indicators that decide whether day-7 retention will
  // hold. Fire-and-forget at the first successful execution of each path
  // (idempotent via the (orgId, eventName) unique index — no double-counts).
  //
  // Notes on overlap:
  //   - first_mailer_sent is intentionally distinct from first_letter_sent:
  //     `letter_sent` fires when physical mail is accepted by a provider; the
  //     `mailer_sent` fires from the email/SMS campaign send path only.
  //   - first_payment_recorded is distinct from first_payment_processed
  //     (Stripe subscription) and first_borrower_payment_received: this
  //     one fires the first time the user MANUALLY records a payment in
  //     bookkeeping (the funnel needs to see "they're using the books",
  //     not "we charged them" or "Stripe webhook fired").
  //   - first_deal_closed already exists above; the brief's listing it
  //     a second time is intentional (we want it in the day-7/day-30
  //     surface) but we re-use the existing canonical event rather
  //     than mint a duplicate.
  "first_lead_enriched",
  "first_comp_run",
  "first_offer_drafted",
  "first_motivation_score_seen",
  "first_pax_question_asked",
  "first_mailer_sent",
  "first_payment_recorded",
  // Quality directive 2026-09-29: queueing physical mail is not mailing it.
  // The Outreach queue records first_mail_queued (it can still be cancelled
  // in the hold or fail at the provider); the flusher records
  // first_letter_sent when a provider accepts a LIVE piece. It used to record
  // first_mailer_sent — the email/SMS event — at queue time.
  "first_mail_queued",
  // Tier 2C (2026-06-10) — server-side funnel truth. These two were
  // previously CLIENT-emitted PostHog events (settings.tsx fired
  // trial_to_paid off the ?subscription=success redirect; use-onboarding
  // fired first_value_reached off onboarding completion), which made the
  // revenue + activation funnel steps spoofable, ad-blockable, and
  // detached from what actually happened. Now:
  //   trial_to_paid       — emitted by the Stripe webhook
  //                         (processSubscriptionCheckoutCompleted), the
  //                         same place first_payment_processed is recorded.
  //   first_value_reached — emitted by the approval kernel at the org's
  //                         first WITNESSED send (the append-only pax_sends
  //                         insert), not at "clicked through onboarding".
  // Both are first-occurrence-idempotent via the (org, eventName) unique
  // index like every other activation event.
  "trial_to_paid",
  "first_value_reached",
  // TTFM North-Star companion (2026-07-03) — the magic moment: a SELLER
  // answered. Mail out the door is our effort; this is the market talking
  // back, and it's the event that decides whether a trial becomes a
  // believer. Fired at the two inbound seams (reply-email webhook, inbound
  // SMS webhook) with eventValue.channel = "email" | "sms".
  "first_seller_response",
] as const;
export type ActivationEvent =
  | typeof ACTIVATION_EVENTS[number]
  | `onboarding_step_${number}_entered`
  | `onboarding_step_${number}_completed`;

export const activationEvents = pgTable("activation_events", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  organizationId: integer("organization_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
  userId: text("user_id"),
  eventName: text("event_name").notNull(),
  eventValue: jsonb("event_value").$type<Record<string, any>>().default({}),
  occurredAt: timestamp("occurred_at", { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  uniqueIndex("activation_events_org_event_unique").on(table.organizationId, table.eventName),
  index("idx_activation_events_org").on(table.organizationId),
  index("idx_activation_events_event").on(table.eventName),
  index("idx_activation_events_occurred_at").on(table.occurredAt),
]);

export type ActivationEventRow = typeof activationEvents.$inferSelect;
export type InsertActivationEvent = typeof activationEvents.$inferInsert;

// Retention events: multi-row per org. Cohort assignment, reactivation,
// churn warnings/events. Append-only; the timeline matters.
export const RETENTION_EVENT_TYPES = [
  "assigned",
  "reactivated",
  "churn_warning",
  "churned",
  "resurrected",
] as const;
export type RetentionEventType = typeof RETENTION_EVENT_TYPES[number];

export const retentionEvents = pgTable("retention_events", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  organizationId: integer("organization_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
  userId: text("user_id"),
  eventType: text("event_type").notNull(),
  cohortName: text("cohort_name"),
  metadata: jsonb("metadata").$type<Record<string, any>>().default({}),
  occurredAt: timestamp("occurred_at", { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  index("idx_retention_events_org").on(table.organizationId),
  index("idx_retention_events_type").on(table.eventType),
  index("idx_retention_events_cohort").on(table.cohortName),
  index("idx_retention_events_occurred_at").on(table.occurredAt),
]);

export type RetentionEvent = typeof retentionEvents.$inferSelect;
export type InsertRetentionEvent = typeof retentionEvents.$inferInsert;

// ─── ML training snapshots ─────────────────────────────────────────────────
// Phase 3 Week 12 (Magnus §1). Captures labels + feature snapshots so
// future model training has a labelled dataset to train on. Model training
// itself is deferred to month 18+; this is the *measurement infrastructure*.
//
// Five outcome types share the same wide table because the columns are
// identical (labels jsonb, features jsonb) and we want a single helper for
// all writes. See migrations/0058_ml_training_snapshots.sql for the long
// version of why this matters.
export const ML_SNAPSHOT_TYPES = [
  "avm_vs_actual",
  "deal_outcome",
  "lead_conversion",
  "churn_outcome",
  "offer_acceptance",
] as const;
export type MlSnapshotType = typeof ML_SNAPSHOT_TYPES[number];

export const ML_SUBJECT_TYPES = ["deal", "lead", "property", "org"] as const;
export type MlSubjectType = typeof ML_SUBJECT_TYPES[number];

export const mlTrainingSnapshots = pgTable("ml_training_snapshots", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  snapshotType: text("snapshot_type").notNull(),
  subjectType: text("subject_type").notNull(),
  subjectId: text("subject_id").notNull(),
  organizationId: integer("organization_id").references(() => organizations.id, { onDelete: "cascade" }),
  labels: jsonb("labels").$type<Record<string, any>>().notNull().default({}),
  features: jsonb("features").$type<Record<string, any>>().notNull().default({}),
  decisionAt: timestamp("decision_at", { withTimezone: true }).notNull(),
  outcomeAt: timestamp("outcome_at", { withTimezone: true }),
  metadata: jsonb("metadata").$type<Record<string, any>>().notNull().default({}),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  uniqueIndex("ml_training_snapshots_unique").on(
    table.snapshotType,
    table.subjectType,
    table.subjectId,
    table.decisionAt,
  ),
  index("idx_ml_snapshots_type_org_created").on(
    table.snapshotType,
    table.organizationId,
    table.createdAt,
  ),
  index("idx_ml_snapshots_type_decision").on(table.snapshotType, table.decisionAt),
  index("idx_ml_snapshots_subject").on(table.subjectType, table.subjectId),
  index("idx_ml_snapshots_outcome_at").on(table.outcomeAt),
]);

export type MlTrainingSnapshot = typeof mlTrainingSnapshots.$inferSelect;
export type InsertMlTrainingSnapshot = typeof mlTrainingSnapshots.$inferInsert;

// Cohort assignments: A/B onboarding flow assignment. One row per
// (org, cohortName). The variant column is the load-bearing dimension.
export const cohortAssignments = pgTable("cohort_assignments", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  organizationId: integer("organization_id").references(() => organizations.id, { onDelete: "cascade" }),
  userId: text("user_id"),
  cohortName: text("cohort_name").notNull(),
  variant: text("variant").notNull().default("control"),
  attributes: jsonb("attributes").$type<Record<string, any>>().default({}),
  assignedAt: timestamp("assigned_at", { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  uniqueIndex("cohort_assignments_org_cohort_unique").on(table.organizationId, table.cohortName),
  index("idx_cohort_assignments_org").on(table.organizationId),
  index("idx_cohort_assignments_user").on(table.userId),
  index("idx_cohort_assignments_name").on(table.cohortName),
  index("idx_cohort_assignments_variant").on(table.cohortName, table.variant),
]);

export type CohortAssignment = typeof cohortAssignments.$inferSelect;
export type InsertCohortAssignment = typeof cohortAssignments.$inferInsert;

// Churn reasons: exit-survey responses + cancellation rationale.
export const CHURN_PRIMARY_REASONS = [
  "price",
  "missing_feature",
  "switched_competitor",
  "no_fit",
  "support",
  "bug_or_reliability",
  "other",
] as const;
export type ChurnPrimaryReason = typeof CHURN_PRIMARY_REASONS[number];

export const churnReasons = pgTable("churn_reasons", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  organizationId: integer("organization_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
  userId: text("user_id"),
  churnedAt: timestamp("churned_at", { withTimezone: true }).notNull().defaultNow(),
  primaryReason: text("primary_reason").notNull(),
  freeText: text("free_text"),
  surveyResponse: jsonb("survey_response").$type<Record<string, any>>().default({}),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  index("idx_churn_reasons_org").on(table.organizationId),
  index("idx_churn_reasons_primary").on(table.primaryReason),
  index("idx_churn_reasons_churned_at").on(table.churnedAt),
]);

export type ChurnReason = typeof churnReasons.$inferSelect;
export type InsertChurnReason = typeof churnReasons.$inferInsert;

// Audit action types
export const AUDIT_ACTIONS = [
  "create",
  "update",
  "delete",
  "login",
  "logout",
  "export",
  "import",
  "consent_granted",
  "consent_revoked",
  "data_purge",
] as const;
export type AuditAction = typeof AUDIT_ACTIONS[number];

// Entity types that can be audited
export const AUDITABLE_ENTITIES = [
  "lead",
  "property", 
  "deal",
  "note",
  "payment",
  "campaign",
  "user",
  "organization",
  "settings",
] as const;
export type AuditableEntity = typeof AUDITABLE_ENTITIES[number];

// ============================================
// NOTIFICATIONS SYSTEM (8.3)
// ============================================

export const NOTIFICATION_TYPES = [
  "task_assigned",
  "task_due",
  "task_overdue",
  "deal_update",
  "deal_stage_changed",
  "payment_received",
  "payment_missed",
  "lead_response",
  "lead_assigned",
  "team_mention",
  "automation_triggered",
  "system_alert",
] as const;
export type NotificationType = typeof NOTIFICATION_TYPES[number];

export const notifications = pgTable("notifications", {
  id: serial("id").primaryKey(),
  organizationId: integer("organization_id").references(() => organizations.id).notNull(),
  userId: text("user_id").notNull(), // Recipient user ID
  
  type: text("type").notNull(), // One of NOTIFICATION_TYPES
  title: text("title").notNull(),
  message: text("message"),
  
  entityType: text("entity_type"), // lead, property, deal, task, payment
  entityId: integer("entity_id"),
  
  isRead: boolean("is_read").default(false),
  readAt: timestamp("read_at"),
  
  metadata: jsonb("metadata").$type<Record<string, any>>(),
  
  createdAt: timestamp("created_at").defaultNow(),
});

export const insertNotificationSchema = createInsertSchema(notifications).omit({
  id: true,
  createdAt: true,
  isRead: true,
  readAt: true,
});
export type InsertNotification = z.infer<typeof insertNotificationSchema>;
export type Notification = typeof notifications.$inferSelect;

// ============================================
// WORKFLOW AUTOMATION
// ============================================

// Trigger event types for workflows
export const WORKFLOW_TRIGGER_EVENTS = [
  "lead.created",
  "lead.updated",
  "lead.status_changed",
  "property.created",
  "property.updated",
  "property.status_changed",
  "deal.created",
  "deal.updated",
  "deal.stage_changed",
  "payment.received",
  "payment.missed",
  // Pillar K (note-investor) lifecycle events. Existing templates
  // referenced note.balloon_approaching + note.ltv_alert but the union
  // didn't declare them; new note-lifecycle templates below add the
  // remaining four. See docs/archive/exhaustive-completion/pillar-k-note-
  // investors-25-personas.md for the persona insights driving these.
  "note.balloon_approaching",
  "note.ltv_alert",
  "note.insurance_expiring_60d",
  "note.escrow_shortfall",
  "note.reperforming_threshold",
  // Pillar L — tax-delinquent specialist lifecycle. See
  // pillar-l-tax-delinquent-25-personas.md.
  "cert.acquired",
  "cert.redemption_period_60d",
  "cert.foreclosure_eligible",
  "cert.redeemed",
  // Pillar M — wholesaler lifecycle. See
  // pillar-m-wholesalers-25-personas.md.
  "deal.contract_signed",
  "deal.assignment_pending",
  "deal.occupied",
  // Buyer-match lifecycle. tpl_buyer_match_found triggered on this event via
  // the engine's local ExtendedTriggerEvent escape hatch; audit Wave 1
  // (wholesaler beta→core) wired a real emitter (buyerEvents.ts → emitBuyerEvent,
  // from buyerMatchingAI's fresh-insert branch), so it graduates into the shared
  // union here and out of the legacy escape hatch.
  "buyer.match_created",
  // Pillar N — subdivider lifecycle. See
  // pillar-n-subdividers-25-personas.md.
  "plat.submitted",
  "subdivision.vendor_milestone",
  "subdivision.phase_recorded",
  // Pillar O — fix-and-flipper lifecycle. See
  // pillar-o-fix-and-flippers-25-personas.md.
  "rehab.milestone",
  "rehab.punch_list_complete",
  // Pillar P — buy-and-hold landlord lifecycle. See
  // pillar-p-landlords-25-personas.md.
  "lease.renewal_countdown_60d",
  "maintenance.request_received",
  "rent.received",
  // lease.expiring_60d GRADUATED out of the engine-local ExtendedTriggerEvent
  // escape hatch in audit Wave 1 (buy_and_hold beta→core): it now has a real
  // emitter (rentalEvents.ts → emitRentalEvent, fired by the daily
  // leaseExpiryDetector job alongside lease.renewal_countdown_60d), so it joins
  // the shared union here and tpl_lease_expiring left
  // LEGACY_EXTENDED_TRIGGER_TEMPLATE_IDS in the same change.
  "lease.expiring_60d",
  // Short-term-rental (STR) lifecycle. reservation.checkout fires when an STR
  // reservation transitions to 'checked_out' (the real production seam in
  // server/routes-rent-ledger.ts PATCH /api/reservations/:id/status →
  // server/services/strEvents.ts → emitStrEvent). Drives the turnover-cleaning
  // template. See shared/schema/rental.ts (reservations) + strMetrics.ts.
  "reservation.checkout",
  // Iyari (Chief of Future) #5 — Owner-change & tax-status delta detector.
  // Derived FREE from the append-only parcel_observations log (migration 0121)
  // by a scheduled diff job (server/services/parcelDeltaDetector.ts). Fires when
  // a tracked parcel fact (owner / owner_address / tax_status / tax_amount)
  // meaningfully changes between the latest two observations for a parcel in a
  // customer's pipeline. This is the killer app of owning longitudinal county-GIS
  // history — the proactive lead signal investors pay PropStream/PropGrid for.
  "parcel.owner_changed",
  "parcel.tax_status_changed",
] as const;

export type WorkflowTriggerEvent = typeof WORKFLOW_TRIGGER_EVENTS[number];

// Action types for workflows
export const WORKFLOW_ACTION_TYPES = [
  "send_email",
  "create_task",
  "update_record",
  "run_agent_skill",
  "send_notification",
  "delay",
] as const;

export type WorkflowActionType = typeof WORKFLOW_ACTION_TYPES[number];

// Workflow trigger configuration
export type WorkflowTrigger = {
  event: WorkflowTriggerEvent;
  conditions?: {
    field: string;
    operator: "equals" | "not_equals" | "contains" | "greater_than" | "less_than" | "in" | "not_in";
    value: any;
  }[];
};

// Workflow action configuration
export type WorkflowAction = {
  id: string;
  type: WorkflowActionType;
  config: {
    // send_email
    to?: string;
    subject?: string;
    body?: string;
    templateId?: string;
    // create_task
    title?: string;
    description?: string;
    priority?: "low" | "medium" | "high";
    assignedTo?: number;
    dueInDays?: number;
    // update_record
    entityType?: "lead" | "property" | "deal";
    updates?: Record<string, any>;
    // run_agent_skill
    skillId?: string;
    skillParams?: Record<string, any>;
    // send_notification
    message?: string;
    notificationType?: "info" | "warning" | "success";
    // delay
    delayMinutes?: number;
  };
};

// Workflow run statuses.
// "waiting" (Wave B "Wire the engine", 2026-07-29) means the run parked on a
// durable `delay` step: it is NOT finished, NOT failed, and will be picked up
// again by the workflow_delay_resume job once `resumeAt` passes. Before this,
// `delay` slept in-process and silently capped at 60s, so a "wait 2 days" step
// resumed after a minute and vanished entirely on restart.
// `completed_with_gaps`: the run reached its end, but at least one step did
// not execute (no rail could run it — "unavailable" — or a rail refused it —
// "blocked"). It was recorded "completed", claiming work that did not occur
// (quality directive 2026-09-29).
// `stopped`: the workflow was turned off (or deleted) before the run finished.
// It is over: turning the workflow back on does not revive it.
export const WORKFLOW_RUN_STATUSES = ["pending", "running", "waiting", "completed", "completed_with_gaps", "failed", "stopped"] as const;
export type WorkflowRunStatus = typeof WORKFLOW_RUN_STATUSES[number];

/**
 * Everything the engine needs to pick a run back up in a DIFFERENT process
 * than the one that had it. Persisted on the run row when it parks, and before
 * and after every step while it runs, so a deploy, crash, or machine swap does
 * not lose the workflow.
 */
export type WorkflowRunResumeState = {
  /** Index of the `delay` action the run parked on; -1 when it did not stop on one. */
  delayActionIndex: number;
  /** Index of the action to execute when the run resumes. */
  nextActionIndex: number;
  /** Interpolation variables accumulated by the steps that already ran. */
  variables: Record<string, any>;
  /** The delay as configured, for the run log (not recomputed on resume). */
  delayMinutes: number;
  /**
   * The steps the run started with, so an edit made while it waits neither
   * repeats nor skips one. Absent on runs parked before 2026-12-31.
   */
  actions?: WorkflowAction[];
  /** The run was started on purpose (a scheduled task, a test) while the workflow was off. */
  startedWhileOff?: boolean;
  /** While the run is `running`: who is working on it (server/services/workflowRunLease.ts). */
  worker?: string;
};

// Workflows table
export const workflows = pgTable("workflows", {
  id: serial("id").primaryKey(),
  organizationId: integer("organization_id").references(() => organizations.id, { onDelete: "cascade" }).notNull(),
  name: text("name").notNull(),
  description: text("description"),
  trigger: jsonb("trigger").$type<WorkflowTrigger>().notNull(),
  actions: jsonb("actions").$type<WorkflowAction[]>().notNull(),
  isActive: boolean("is_active").default(true).notNull(),
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
});

export const insertWorkflowSchema = createInsertSchema(workflows).omit({
  id: true,
  createdAt: true,
  updatedAt: true,
});
export type InsertWorkflow = z.infer<typeof insertWorkflowSchema>;
export type Workflow = typeof workflows.$inferSelect;

// Workflow execution log entry
export type WorkflowExecutionLogEntry = {
  actionId: string;
  actionType: WorkflowActionType;
  status: "pending" | "running" | "completed" | "failed" | "skipped";
  startedAt?: string;
  completedAt?: string;
  result?: any;
  error?: string;
};

// Workflow runs table (execution history)
export const workflowRuns = pgTable("workflow_runs", {
  id: serial("id").primaryKey(),
  workflowId: integer("workflow_id").references(() => workflows.id, { onDelete: "cascade" }).notNull(),
  status: text("status").$type<WorkflowRunStatus>().notNull().default("pending"),
  triggerData: jsonb("trigger_data").$type<{
    event: WorkflowTriggerEvent;
    entityId?: number;
    entityType?: string;
    data?: Record<string, any>;
    previousData?: Record<string, any>;
  }>(),
  executionLog: jsonb("execution_log").$type<WorkflowExecutionLogEntry[]>(),
  startedAt: timestamp("started_at"),
  completedAt: timestamp("completed_at"),
  error: text("error"),
  // Waiting: when the run wakes, and where it picks up. Running: until when its
  // worker is known to be alive, and the step it has reached. Cleared when the
  // run ends. Indexed for the sweep in server/jobs/workflowDelayResume.ts.
  resumeAt: timestamp("resume_at"),
  resumeState: jsonb("resume_state").$type<WorkflowRunResumeState>(),
});

export const insertWorkflowRunSchema = createInsertSchema(workflowRuns).omit({
  id: true,
});
export type InsertWorkflowRun = z.infer<typeof insertWorkflowRunSchema>;
export type WorkflowRun = typeof workflowRuns.$inferSelect;

// ============================================
// ENTITY COMMENTS (Section 11)
// ============================================

export const entityComments = pgTable("entity_comments", {
  id: serial("id").primaryKey(),
  organizationId: integer("organization_id").references(() => organizations.id).notNull(),
  entityType: text("entity_type").notNull(), // "lead" | "deal" | "property" | "note"
  entityId: integer("entity_id").notNull(),
  userId: text("user_id").notNull(),
  content: text("content").notNull(),
  mentions: jsonb("mentions").$type<string[]>().default([]),
  createdAt: timestamp("created_at").defaultNow(),
}, (t) => [
  index("ec_entity_idx").on(t.entityType, t.entityId),
  index("ec_org_created_idx").on(t.organizationId, t.createdAt),
]);
export type EntityComment = typeof entityComments.$inferSelect;
