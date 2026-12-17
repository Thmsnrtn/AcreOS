/**
 * support-desk — extracted from the shared/schema.ts monolith on 2026-12-17
 * (DEFECT-0048, batch 3) and re-exported through that barrel, so every
 * `import { … } from "@shared/schema"` is unchanged. Theme: AI customer support and support tickets / knowledge base.
 * Sections, verbatim:
 *   - AI CUSTOMER SUPPORT SYSTEM
 *   - SUPPORT TICKETS & KNOWLEDGE BASE
 *
 * Monolith tables are imported from "../schema" and used only lazily
 * (inside references(() => …) or a table's index callback); the barrel's
 * `export *` is hoisted, so this module evaluates before the monolith's body
 * and must never read one eagerly. Nothing in the monolith reads this
 * module's tables eagerly either.
 */
import { boolean, index, integer, jsonb, numeric, pgTable, primaryKey, serial, text, timestamp } from "drizzle-orm/pg-core";
import { createInsertSchema } from "../db/createInsertSchema";
import { z } from "zod";
import { organizations, paxObservations } from "../schema";

// ============================================
// AI CUSTOMER SUPPORT SYSTEM
// ============================================

// Support case categories and priorities
export const SUPPORT_CATEGORIES = {
  billing: { name: "Billing & Payments", priority: 2 },
  technical: { name: "Technical Issue", priority: 2 },
  account: { name: "Account Settings", priority: 1 },
  feature: { name: "Feature Question", priority: 1 },
  bug: { name: "Bug Report", priority: 3 },
  data: { name: "Data & Import/Export", priority: 2 },
  integration: { name: "Integration Help", priority: 2 },
  other: { name: "Other", priority: 1 },
} as const;

export type SupportCategory = keyof typeof SUPPORT_CATEGORIES;

// Support case statuses
export const SUPPORT_STATUSES = {
  open: { name: "Open", color: "blue" },
  ai_handling: { name: "AI Handling", color: "purple" },
  awaiting_user: { name: "Awaiting User Response", color: "yellow" },
  escalated: { name: "Escalated to Human", color: "red" },
  resolved: { name: "Resolved", color: "green" },
  closed: { name: "Closed", color: "gray" },
} as const;

export type SupportStatus = keyof typeof SUPPORT_STATUSES;

// SLA targets by priority level (hours to first response)
// Priority scale: 1=low, 2=normal, 3=medium, 4=high, 5=critical
export const SLA_HOURS = {
  5: 1,   // critical → 1 hour
  4: 4,   // high → 4 hours
  3: 24,  // medium → 24 hours
  2: 48,  // normal → 48 hours
  1: 72,  // low → 72 hours
} as const;

export type SlaStatus = "on_track" | "at_risk" | "breached";

export interface SlaInfo {
  slaDeadline: Date;
  slaStatus: SlaStatus;
  hoursUntilBreached: number; // negative = already breached
}

/** Compute SLA metadata for a support case given its priority and createdAt. */
export function computeSla(priority: number, createdAt: Date | string): SlaInfo {
  const p = (priority in SLA_HOURS ? priority : 1) as keyof typeof SLA_HOURS;
  const slaHours = SLA_HOURS[p] ?? 72;
  const created = new Date(createdAt);
  const slaDeadline = new Date(created.getTime() + slaHours * 60 * 60 * 1000);
  const now = new Date();
  const msUntil = slaDeadline.getTime() - now.getTime();
  const hoursUntilBreached = msUntil / (60 * 60 * 1000);
  let slaStatus: SlaStatus;
  if (hoursUntilBreached < 0) {
    slaStatus = "breached";
  } else if (hoursUntilBreached < slaHours * 0.25) {
    slaStatus = "at_risk";
  } else {
    slaStatus = "on_track";
  }
  return { slaDeadline, slaStatus, hoursUntilBreached };
}

// Support cases (tickets)
export const supportCases = pgTable("support_cases", {
  id: serial("id").primaryKey(),
  organizationId: integer("organization_id").references(() => organizations.id).notNull(),
  userId: text("user_id").notNull(), // Replit user ID who created the case
  
  // Case details
  subject: text("subject").notNull(),
  category: text("category").notNull().default("other"), // billing, technical, account, feature, bug, data, integration, other
  status: text("status").notNull().default("open"), // open, ai_handling, awaiting_user, escalated, resolved, closed
  priority: integer("priority").notNull().default(1), // 1-5 (1=low, 5=critical)
  
  // AI classification
  aiClassification: jsonb("ai_classification").$type<{
    category: string;
    confidence: number;
    suggestedPlaybook?: string;
    sentiment?: "positive" | "neutral" | "negative" | "frustrated";
    urgency?: "low" | "medium" | "high" | "critical";
  }>(),
  
  // Resolution tracking
  resolvedAt: timestamp("resolved_at"),
  resolutionSummary: text("resolution_summary"),
  resolutionType: text("resolution_type"), // auto_resolved, user_resolved, escalated_resolved, closed_no_action
  
  // Escalation
  escalatedAt: timestamp("escalated_at"),
  escalationReason: text("escalation_reason"),
  assignedTo: text("assigned_to"), // admin user ID if escalated
  
  // Metrics
  aiAttempts: integer("ai_attempts").default(0), // how many times AI tried to resolve
  userSatisfaction: integer("user_satisfaction"), // 1-5 rating after resolution
  
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
});

export const insertSupportCaseSchema = createInsertSchema(supportCases).omit({ id: true, createdAt: true, updatedAt: true });
export type InsertSupportCase = z.infer<typeof insertSupportCaseSchema>;
export type SupportCase = typeof supportCases.$inferSelect;

// Support messages within a case
export const supportMessages = pgTable("support_messages", {
  id: serial("id").primaryKey(),
  caseId: integer("case_id").references(() => supportCases.id).notNull(),
  
  // Message details
  role: text("role").notNull(), // user, ai_support, human_support, system
  content: text("content").notNull(),
  
  // AI-specific fields
  aiModel: text("ai_model"), // which model generated the response
  aiConfidence: numeric("ai_confidence"), // confidence in the response (0-1)
  playbookUsed: text("playbook_used"), // which playbook was applied
  
  // Action tracking
  actionsAttempted: jsonb("actions_attempted").$type<Array<{
    action: string;
    success: boolean;
    details?: string;
  }>>(),
  
  createdAt: timestamp("created_at").defaultNow(),
});

export const insertSupportMessageSchema = createInsertSchema(supportMessages).omit({ id: true, createdAt: true });
export type InsertSupportMessage = z.infer<typeof insertSupportMessageSchema>;
export type SupportMessage = typeof supportMessages.$inferSelect;

// Support actions (what AI can do to resolve issues)
export const supportActions = pgTable("support_actions", {
  id: serial("id").primaryKey(),
  caseId: integer("case_id").references(() => supportCases.id).notNull(),
  messageId: integer("message_id").references(() => supportMessages.id),
  
  // Action details
  actionType: text("action_type").notNull(), // credit_adjustment, settings_change, password_reset, data_export, etc.
  actionDetails: jsonb("action_details").$type<Record<string, any>>(),
  
  // Outcome
  success: boolean("success").notNull(),
  errorMessage: text("error_message"),
  resultDetails: jsonb("result_details").$type<Record<string, any>>(),
  
  // Audit trail
  performedBy: text("performed_by").notNull(), // 'ai_support' or admin user ID
  approvedBy: text("approved_by"), // if action required approval
  
  createdAt: timestamp("created_at").defaultNow(),
});

export const insertSupportActionSchema = createInsertSchema(supportActions).omit({ id: true, createdAt: true });
export type InsertSupportAction = z.infer<typeof insertSupportActionSchema>;
export type SupportAction = typeof supportActions.$inferSelect;

// Support playbooks (automated resolution scripts)
export const supportPlaybooks = pgTable("support_playbooks", {
  id: serial("id").primaryKey(),
  
  // Playbook identity
  name: text("name").notNull(),
  slug: text("slug").notNull().unique(),
  description: text("description"),
  category: text("category").notNull(), // matches support categories
  
  // Trigger conditions
  triggerPatterns: jsonb("trigger_patterns").$type<string[]>(), // keywords/patterns to match
  triggerConditions: jsonb("trigger_conditions").$type<{
    requiredContext?: string[];
    excludePatterns?: string[];
    minConfidence?: number;
  }>(),
  
  // Actions to take
  steps: jsonb("steps").$type<Array<{
    stepNumber: number;
    actionType: string;
    actionParams: Record<string, any>;
    successMessage: string;
    failureMessage: string;
    continueOnFailure: boolean;
  }>>(),
  
  // Response templates
  initialResponse: text("initial_response"), // first message to user
  successResponse: text("success_response"), // if all steps succeed
  failureResponse: text("failure_response"), // if steps fail
  escalationResponse: text("escalation_response"), // if escalating
  
  // Guardrails
  maxCreditAdjustment: integer("max_credit_adjustment"), // max cents AI can adjust
  requiresApproval: boolean("requires_approval").default(false),
  canEscalate: boolean("can_escalate").default(true),
  
  // Metrics
  timesUsed: integer("times_used").default(0),
  successRate: numeric("success_rate"),
  
  isActive: boolean("is_active").default(true),
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
});

export const insertSupportPlaybookSchema = createInsertSchema(supportPlaybooks).omit({ id: true, createdAt: true, updatedAt: true });
export type InsertSupportPlaybook = z.infer<typeof insertSupportPlaybookSchema>;
export type SupportPlaybook = typeof supportPlaybooks.$inferSelect;

// Default playbooks for common issues
export const DEFAULT_SUPPORT_PLAYBOOKS = [
  {
    name: "Credit Balance Inquiry",
    slug: "credit_balance_inquiry",
    description: "Help users understand their credit balance and usage",
    category: "billing",
    triggerPatterns: ["credit balance", "credits", "how many credits", "usage", "charged", "balance"],
    steps: [
      { stepNumber: 1, actionType: "get_credit_balance", actionParams: {}, successMessage: "Retrieved your credit balance", failureMessage: "Could not retrieve balance", continueOnFailure: false },
      { stepNumber: 2, actionType: "get_recent_usage", actionParams: { days: 30 }, successMessage: "Retrieved your recent usage", failureMessage: "Could not retrieve usage", continueOnFailure: true },
    ],
    initialResponse: "Let me check your credit balance and recent usage for you.",
    successResponse: "Here's your current credit information. Is there anything specific you'd like to understand better?",
    maxCreditAdjustment: 0,
    canEscalate: true,
  },
  {
    name: "Courtesy Credit Request",
    slug: "courtesy_credit",
    description: "Issue small courtesy credits for minor issues",
    category: "billing",
    triggerPatterns: ["refund", "credit", "compensation", "not working", "error", "failed", "issue"],
    steps: [
      { stepNumber: 1, actionType: "check_recent_issues", actionParams: {}, successMessage: "Checked for recent issues", failureMessage: "Could not check issues", continueOnFailure: false },
      { stepNumber: 2, actionType: "issue_courtesy_credit", actionParams: { maxCents: 500 }, successMessage: "Issued courtesy credit", failureMessage: "Could not issue credit", continueOnFailure: false },
    ],
    initialResponse: "I understand you've had an issue. Let me look into this and see what I can do to help.",
    successResponse: "I've added a courtesy credit to your account. Is there anything else I can help with?",
    maxCreditAdjustment: 500, // $5 max
    canEscalate: true,
  },
  {
    name: "Feature Explanation",
    slug: "feature_explanation",
    description: "Explain how features work",
    category: "feature",
    triggerPatterns: ["how do i", "how does", "what is", "explain", "help with", "tutorial"],
    steps: [
      { stepNumber: 1, actionType: "identify_feature", actionParams: {}, successMessage: "Identified the feature", failureMessage: "Could not identify feature", continueOnFailure: false },
      { stepNumber: 2, actionType: "generate_explanation", actionParams: {}, successMessage: "Generated explanation", failureMessage: "Could not generate explanation", continueOnFailure: false },
    ],
    initialResponse: "I'd be happy to help explain that feature!",
    successResponse: "Does this help answer your question? Let me know if you'd like more details.",
    maxCreditAdjustment: 0,
    canEscalate: true,
  },
  {
    name: "Technical Troubleshooting",
    slug: "technical_troubleshooting",
    description: "Diagnose and resolve technical issues",
    category: "technical",
    triggerPatterns: ["not working", "error", "broken", "bug", "problem", "can't", "won't", "stuck"],
    steps: [
      { stepNumber: 1, actionType: "run_diagnostics", actionParams: {}, successMessage: "Ran system diagnostics", failureMessage: "Could not run diagnostics", continueOnFailure: false },
      { stepNumber: 2, actionType: "check_known_issues", actionParams: {}, successMessage: "Checked known issues", failureMessage: "Could not check issues", continueOnFailure: true },
      { stepNumber: 3, actionType: "attempt_fix", actionParams: {}, successMessage: "Applied fix", failureMessage: "Could not apply fix", continueOnFailure: true },
    ],
    initialResponse: "I'm sorry to hear you're having trouble. Let me run some diagnostics to see what's happening.",
    successResponse: "I've identified the issue and applied a fix. Please try again and let me know if you're still having problems.",
    failureResponse: "I wasn't able to resolve this automatically. Let me escalate this to our team for a closer look.",
    maxCreditAdjustment: 0,
    canEscalate: true,
  },
] as const;

// ============================================
// SUPPORT TICKETS & KNOWLEDGE BASE
// ============================================

export const supportTickets = pgTable("support_tickets", {
  id: serial("id").primaryKey(),
  organizationId: integer("organization_id").references(() => organizations.id).notNull(),
  userId: text("user_id").notNull(),
  
  // Ticket details
  subject: text("subject").notNull(),
  description: text("description").notNull(),
  category: text("category").notNull().default("general"), // general, billing, technical, feature_request, bug_report
  priority: text("priority").notNull().default("normal"), // low, normal, high, urgent
  status: text("status").notNull().default("open"), // open, in_progress, waiting_on_customer, resolved, closed
  
  // AI handling
  assignedAgent: text("assigned_agent"), // pax (Support Agent), pax, or null for human
  aiHandled: boolean("ai_handled").default(false),
  aiConfidenceScore: numeric("ai_confidence_score"), // 0-100 confidence in resolution
  aiResolutionAttempts: integer("ai_resolution_attempts").default(0),

  // ── Andrei — autonomous-resolve calibration loop (close the loop) ──────────
  // When Pax auto-resolves a ticket on its SELF-REPORTED confidence, the only
  // way calibration can ever learn is if the OUTCOME of that decision is
  // labeled later. These two columns are that label:
  //   aiResolutionOutcome: null while the decision stands unobserved, then
  //     'held' (stayed resolved / not contradicted), 'reopened' (the customer
  //     posted again on an auto-resolved ticket → the answer didn't land), or
  //     'csat_negative' (the customer rated it ≤2★ / thumbs-down).
  //   aiResolutionReopened: convenience bool mirroring the reopen case for fast
  //     filtering. A reopened OR csat_negative outcome == "was corrected" — the
  //     label the Brier/calibration job needs to know an auto-resolve was wrong.
  // Set by gradeAutoResolvedTicket() (server/services/andrei/supportResolverCalibration.ts)
  // from the reopen/CSAT handlers + the daily grader. Pax's live auto-resolve
  // THRESHOLD is unchanged — this only INSTRUMENTS the outcome so the data to
  // govern that threshold later exists.
  aiResolutionOutcome: text("ai_resolution_outcome"), // null | held | reopened | csat_negative
  aiResolutionReopened: boolean("ai_resolution_reopened").default(false),
  
  // Resolution details
  resolution: text("resolution"),
  resolutionType: text("resolution_type"), // auto_fixed, knowledge_base, escalated, manual
  resolvedAt: timestamp("resolved_at"),
  resolvedBy: text("resolved_by"), // user_id or agent name
  
  // Customer satisfaction
  customerRating: integer("customer_rating"), // 1-5 stars
  customerFeedback: text("customer_feedback"),
  
  // Context for AI
  pageContext: text("page_context"), // Which page user was on
  errorContext: jsonb("error_context").$type<{
    errorMessage?: string;
    stackTrace?: string;
    browserInfo?: string;
    screenSize?: string;
  }>(),
  
  // Escalation diagnostic bundle (auto-gathered when escalating)
  escalationBundle: jsonb("escalation_bundle").$type<{
    gatheredAt: string;
    organization: any;
    dataCounts: any;
    usageLimits: any;
    activeAlerts: any[];
    serviceHealth: any;
    recentActivity: any[];
    recentApiErrors: any[];
    previousIssues: any[];
    solutionsTried: any[];
  }>(),
  
  // Metadata
  source: text("source").notNull().default("in_app"), // in_app, email, chat
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
}, (table) => [
  index("support_tickets_org_idx").on(table.organizationId),
  index("support_tickets_status_idx").on(table.status),
  index("support_tickets_user_idx").on(table.userId),
]);

export const supportTicketMessages = pgTable("support_ticket_messages", {
  id: serial("id").primaryKey(),
  ticketId: integer("ticket_id").references(() => supportTickets.id).notNull(),
  
  role: text("role").notNull(), // user, agent, system
  content: text("content").notNull(),
  agentName: text("agent_name"), // Pax, Pax, or human agent name
  
  // For AI messages
  toolsUsed: jsonb("tools_used").$type<string[]>(),
  actionsPerformed: jsonb("actions_performed").$type<Array<{
    action: string;
    target: string;
    result: string;
    success: boolean;
  }>>(),
  
  createdAt: timestamp("created_at").defaultNow(),
}, (table) => [
  index("support_ticket_messages_ticket_idx").on(table.ticketId),
]);

export const knowledgeBaseArticles = pgTable("knowledge_base_articles", {
  id: serial("id").primaryKey(),
  
  title: text("title").notNull(),
  slug: text("slug").notNull().unique(),
  content: text("content").notNull(), // Markdown content
  summary: text("summary"), // Short summary for search results
  
  category: text("category").notNull(), // getting_started, leads, properties, deals, finance, campaigns, ai, integrations, billing
  tags: jsonb("tags").$type<string[]>().default([]),
  
  // For AI matching
  keywords: jsonb("keywords").$type<string[]>().default([]),
  relatedIssues: jsonb("related_issues").$type<string[]>().default([]), // Common error messages or issues this solves
  
  // Troubleshooting steps
  troubleshootingSteps: jsonb("troubleshooting_steps").$type<Array<{
    step: number;
    instruction: string;
    expectedResult: string;
  }>>(),
  
  // Auto-fix capability
  canAutoFix: boolean("can_auto_fix").default(false),
  autoFixToolName: text("auto_fix_tool_name"), // Tool the AI can call to fix this
  autoFixParameters: jsonb("auto_fix_parameters").$type<Record<string, any>>(),
  
  // Analytics
  viewCount: integer("view_count").default(0),
  helpfulCount: integer("helpful_count").default(0),
  notHelpfulCount: integer("not_helpful_count").default(0),

  // Tahoe E3 / Rafe — KB auto-publish from resolved tickets.
  // `isDraft` gates the article from /api/support/knowledge-base reads.
  // `sourceTicketId` ties the draft back to the resolved ticket so a
  // reviewer can audit the conversation before publishing. `draftStatus`
  // is "pending_review" until the founder/admin clicks Publish (→ "published")
  // or Dismiss (→ "dismissed"). isPublished flips on publish.
  isDraft: boolean("is_draft").default(false),
  draftStatus: text("draft_status"), // pending_review | published | dismissed | null (already-live)
  sourceTicketId: integer("source_ticket_id").references(() => supportTickets.id),

  isPublished: boolean("is_published").default(true),
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
}, (table) => [
  index("kb_articles_category_idx").on(table.category),
  index("kb_articles_slug_idx").on(table.slug),
  index("kb_articles_draft_status_idx").on(table.draftStatus, table.createdAt),
]);

// Track AI resolution history for learning
export const supportResolutionHistory = pgTable("support_resolution_history", {
  id: serial("id").primaryKey(),
  organizationId: integer("organization_id").references(() => organizations.id).notNull(),
  ticketId: integer("ticket_id").references(() => supportTickets.id),
  
  issueType: text("issue_type").notNull(),
  issuePattern: text("issue_pattern"), // Regex or keyword pattern
  
  variantName: text("variant_name"), // For A/B testing different resolution approaches
  resolutionApproach: text("resolution_approach").notNull(),
  toolsUsed: jsonb("tools_used").$type<string[]>(),
  customerEffortScore: integer("customer_effort_score"), // 1-5 how much effort from customer
  
  wasSuccessful: boolean("was_successful").notNull(),
  customerSatisfied: boolean("customer_satisfied"),
  
  // For improving AI
  lessonLearned: text("lesson_learned"),
  
  createdAt: timestamp("created_at").defaultNow(),
}, (table) => [
  index("resolution_history_issue_type_idx").on(table.issueType),
]);

export const insertSupportTicketSchema = createInsertSchema(supportTickets).omit({
  id: true,
  createdAt: true,
  updatedAt: true,
});
export type InsertSupportTicket = z.infer<typeof insertSupportTicketSchema>;
export type SupportTicket = typeof supportTickets.$inferSelect;

export const insertSupportTicketMessageSchema = createInsertSchema(supportTicketMessages).omit({
  id: true,
  createdAt: true,
});
export type InsertSupportTicketMessage = z.infer<typeof insertSupportTicketMessageSchema>;
export type SupportTicketMessage = typeof supportTicketMessages.$inferSelect;

export const insertKnowledgeBaseArticleSchema = createInsertSchema(knowledgeBaseArticles).omit({
  id: true,
  createdAt: true,
  updatedAt: true,
});
export type InsertKnowledgeBaseArticle = z.infer<typeof insertKnowledgeBaseArticleSchema>;
export type KnowledgeBaseArticle = typeof knowledgeBaseArticles.$inferSelect;

export const insertSupportResolutionHistorySchema = createInsertSchema(supportResolutionHistory).omit({
  id: true,
  createdAt: true,
});
export type InsertSupportResolutionHistory = z.infer<typeof insertSupportResolutionHistorySchema>;
export type SupportResolutionHistory = typeof supportResolutionHistory.$inferSelect;

// Multi-session memory for Pax - stores context across conversations
export const paxMemory = pgTable("pax_memory", {
  id: serial("id").primaryKey(),
  organizationId: integer("organization_id").references(() => organizations.id).notNull(),
  userId: text("user_id").notNull(),
  
  // Memory type for different kinds of remembered information
  memoryType: text("memory_type").notNull(), // issue_history, preference, solution_tried, escalation, context
  
  // The remembered information
  key: text("key").notNull(), // e.g., "last_billing_issue", "preferred_contact_method", "tried_cache_clear"
  value: jsonb("value").$type<{
    summary?: string;
    details?: any;
    issueType?: string;
    toolsUsed?: string[];
    resolution?: string;
    wasSuccessful?: boolean;
    timestamp?: string;
  }>(),
  
  // Relevance and expiry
  importance: integer("importance").default(5), // 1-10 scale, higher = more important to remember
  expiresAt: timestamp("expires_at"), // Optional expiry for temporary memories
  
  // Source tracking
  sourceTicketId: integer("source_ticket_id").references(() => supportTickets.id),
  
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
}, (table) => [
  index("pax_memory_org_user_idx").on(table.organizationId, table.userId),
  index("pax_memory_type_idx").on(table.memoryType),
  index("pax_memory_key_idx").on(table.key),
]);

export const insertPaxMemorySchema = createInsertSchema(paxMemory).omit({
  id: true,
  createdAt: true,
  updatedAt: true,
});
export type InsertPaxMemory = z.infer<typeof insertPaxMemorySchema>;
export type PaxMemory = typeof paxMemory.$inferSelect;

// Track self-healing fix attempts with retry logic
export const fixAttempts = pgTable("fix_attempts", {
  id: serial("id").primaryKey(),
  organizationId: integer("organization_id").references(() => organizations.id).notNull(),
  
  issuePattern: text("issue_pattern").notNull(),
  fixAction: text("fix_action").notNull(),
  
  attemptNumber: integer("attempt_number").notNull().default(1),
  status: text("status").notNull().default("pending"), // pending, success, failed, escalated
  
  errorMessage: text("error_message"),
  result: jsonb("result").$type<{
    success: boolean;
    details?: string;
    fixedAt?: string;
    retryAfter?: string;
  }>(),
  
  sourceObservationId: integer("source_observation_id").references(() => paxObservations.id),
  sourceTicketId: integer("source_ticket_id").references(() => supportTickets.id),
  escalatedAt: timestamp("escalated_at"),
  
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
}, (table) => [
  index("fix_attempts_org_idx").on(table.organizationId),
  index("fix_attempts_pattern_idx").on(table.issuePattern),
  index("fix_attempts_status_idx").on(table.status),
]);

export const insertFixAttemptSchema = createInsertSchema(fixAttempts).omit({
  id: true,
  createdAt: true,
  updatedAt: true,
});
export type InsertFixAttempt = z.infer<typeof insertFixAttemptSchema>;
export type FixAttempt = typeof fixAttempts.$inferSelect;

// Cross-org learning patterns - learnings that apply across all organizations
export const paxCrossOrgLearnings = pgTable("pax_cross_org_learnings", {
  id: serial("id").primaryKey(),
  
  issuePattern: text("issue_pattern").notNull(),
  issueCategory: text("issue_category").notNull(), // billing, ai, leads, properties, etc.
  
  resolutionApproach: text("resolution_approach").notNull(),
  lessonLearned: text("lesson_learned"),
  
  applicableCategories: jsonb("applicable_categories").$type<string[]>().default([]),
  keywords: jsonb("keywords").$type<string[]>().default([]),
  
  successCount: integer("success_count").default(0),
  failureCount: integer("failure_count").default(0),
  successRate: numeric("success_rate").default("0"),
  
  isAutoFixable: boolean("is_auto_fixable").default(false),
  autoFixAction: text("auto_fix_action"),
  
  sourceTicketIds: jsonb("source_ticket_ids").$type<number[]>().default([]),
  contributingOrgIds: jsonb("contributing_org_ids").$type<number[]>().default([]),
  contributingOrgs: integer("contributing_orgs").default(0),
  
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
}, (table) => [
  index("cross_org_learnings_category_idx").on(table.issueCategory),
  index("cross_org_learnings_pattern_idx").on(table.issuePattern),
]);

export const insertPaxCrossOrgLearningSchema = createInsertSchema(paxCrossOrgLearnings).omit({
  id: true,
  createdAt: true,
  updatedAt: true,
});
export type InsertPaxCrossOrgLearning = z.infer<typeof insertPaxCrossOrgLearningSchema>;
export type PaxCrossOrgLearning = typeof paxCrossOrgLearnings.$inferSelect;
