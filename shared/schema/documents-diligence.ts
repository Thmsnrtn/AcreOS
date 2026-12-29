/**
 * documents-diligence — extracted from the shared/schema.ts monolith on 2026-12-17
 * (DEFECT-0048, batch 3) and re-exported through that barrel, so every
 * `import { … } from "@shared/schema"` is unchanged. Theme: due diligence, document templates, e-signatures, portfolio and disposition.
 * Sections, verbatim:
 *   - DUE DILIGENCE CHECKLISTS
 *   - DUE DILIGENCE: CHECKLISTS & RESEARCH
 *   - DOCUMENTS: TEMPLATES & E-SIGNATURES
 *   - NATIVE E-SIGNATURES
 *   - PHASE 5: PORTFOLIO, DOCUMENTS, CASH FLOW, COMPLIANCE
 *   - PHASE 6: BUYER MATCHING, QUALIFICATION, DISPOSITION
 *   - DEAL ROOM MESSAGES & DOCUMENTS (Tasks 45-52)
 *
 * Monolith tables are imported from "../schema" and used only lazily
 * (inside references(() => …) or a table's index callback); the barrel's
 * `export *` is hoisted, so this module evaluates before the monolith's body
 * and must never read one eagerly. Nothing in the monolith reads this
 * module's tables eagerly either.
 */
import { boolean, date, index, integer, jsonb, numeric, pgTable, primaryKey, serial, text, timestamp, varchar } from "drizzle-orm/pg-core";
import { createInsertSchema } from "../db/createInsertSchema";
import { z } from "zod";
import { dealRooms } from "./marketplace";
import { deals, leads, notes, organizations, properties } from "../schema";

// ============================================
// DUE DILIGENCE CHECKLISTS
// ============================================

// Checklist item type for templates
export type DueDiligenceChecklistItem = {
  id: string;
  category: string;
  name: string;
  description?: string;
  required: boolean;
};

// Due diligence templates
export const dueDiligenceTemplates = pgTable("due_diligence_templates", {
  id: serial("id").primaryKey(),
  organizationId: integer("organization_id").references(() => organizations.id).notNull(),
  name: text("name").notNull(),
  items: jsonb("items").$type<DueDiligenceChecklistItem[]>().notNull(),
  isDefault: boolean("is_default").notNull().default(false),
  createdAt: timestamp("created_at").defaultNow(),
});

// Due diligence items for tracking completion on individual properties
export const dueDiligenceItems = pgTable("due_diligence_items", {
  id: serial("id").primaryKey(),
  propertyId: integer("property_id").references(() => properties.id).notNull(),
  templateId: integer("template_id").references(() => dueDiligenceTemplates.id),
  itemName: text("item_name").notNull(),
  category: text("category").notNull(),
  completed: boolean("completed").notNull().default(false),
  completedBy: text("completed_by"), // user ID who completed
  completedAt: timestamp("completed_at"),
  notes: text("notes"),
  createdAt: timestamp("created_at").defaultNow(),
});

// Insert schemas
export const insertDueDiligenceTemplateSchema = createInsertSchema(dueDiligenceTemplates).omit({ id: true, createdAt: true });
export const insertDueDiligenceItemSchema = createInsertSchema(dueDiligenceItems).omit({ id: true, createdAt: true });

// Types
export type DueDiligenceTemplate = typeof dueDiligenceTemplates.$inferSelect;
export type InsertDueDiligenceTemplate = z.infer<typeof insertDueDiligenceTemplateSchema>;
export type DueDiligenceItem = typeof dueDiligenceItems.$inferSelect;
export type InsertDueDiligenceItem = z.infer<typeof insertDueDiligenceItemSchema>;

// Default templates for real estate due diligence
export const DEFAULT_DUE_DILIGENCE_TEMPLATES = [
  {
    name: "Standard Land Due Diligence",
    items: [
      { id: "title-1", category: "Title Search", name: "Clear title verified", description: "Confirm property has clear title with no disputes", required: true },
      { id: "title-2", category: "Title Search", name: "No liens on property", description: "Check for any outstanding liens", required: true },
      { id: "title-3", category: "Title Search", name: "No encumbrances", description: "Verify no restrictive encumbrances", required: true },
      { id: "title-4", category: "Title Search", name: "Back taxes paid", description: "Confirm all property taxes are current", required: true },
      { id: "physical-1", category: "Physical", name: "Access road verified", description: "Legal access to property confirmed", required: true },
      { id: "physical-2", category: "Physical", name: "Utilities available", description: "Check availability of electric, water, sewer", required: false },
      { id: "physical-3", category: "Physical", name: "Topography assessed", description: "Evaluate terrain and buildability", required: false },
      { id: "physical-4", category: "Physical", name: "Flood zone check", description: "Verify FEMA flood zone status", required: true },
      { id: "physical-5", category: "Physical", name: "Environmental review", description: "Check for environmental issues or wetlands", required: true },
      { id: "legal-1", category: "Legal", name: "Zoning verified", description: "Confirm current zoning and allowed uses", required: true },
      { id: "legal-2", category: "Legal", name: "Restrictions reviewed", description: "Check deed restrictions and HOA rules", required: false },
      { id: "legal-3", category: "Legal", name: "Easements identified", description: "Locate and review all easements", required: true },
      { id: "legal-4", category: "Legal", name: "Mineral rights confirmed", description: "Verify mineral rights status", required: false },
      { id: "financial-1", category: "Financial", name: "Tax assessment reviewed", description: "Review current tax assessment value", required: true },
      { id: "financial-2", category: "Financial", name: "Market comps analyzed", description: "Compare to recent sales in area", required: true },
      { id: "financial-3", category: "Financial", name: "ROI calculation completed", description: "Calculate expected return on investment", required: false },
    ],
  },
] as const;

// ============================================
// DUE DILIGENCE: CHECKLISTS & RESEARCH
// ============================================

export const dueDiligenceChecklists = pgTable("due_diligence_checklists", {
  id: serial("id").primaryKey(),
  organizationId: integer("organization_id").references(() => organizations.id).notNull(),
  propertyId: integer("property_id").references(() => properties.id).notNull(),
  
  status: text("status").notNull().default("in_progress"), // in_progress, completed, failed
  completedPercent: integer("completed_percent").default(0),
  
  items: jsonb("items").$type<{
    id: string;
    category: string; // title, environmental, zoning, access, utilities, taxes
    name: string;
    status: string; // pending, passed, failed, warning, skipped
    notes?: string;
    dataSource?: string;
    verifiedAt?: string;
    verifiedBy?: string;
    autoVerified?: boolean;
    requiresManualReview?: boolean;
    lookupNote?: string; // what the last lookup found, or why it could not answer
    researchData?: unknown; // the lookup response behind the status
  }[]>(),
  
  floodZone: jsonb("flood_zone").$type<{
    zone?: string; // A, AE, X, etc.
    inFloodplain?: boolean;
    panelNumber?: string;
    effectiveDate?: string;
    source?: string;
  }>(),
  
  wetlands: jsonb("wetlands").$type<{
    hasWetlands?: boolean;
    wetlandType?: string;
    acresAffected?: number;
    source?: string;
    verified?: boolean;
  }>(),
  
  taxInfo: jsonb("tax_info").$type<{
    annualTaxAmount?: number;
    backTaxesOwed?: number;
    taxSaleScheduled?: boolean;
    taxSaleDate?: string;
    assessedValue?: number;
    taxRate?: number;
    paymentHistory?: { year: number; amount: number; status: string }[];
  }>(),
  
  hoaInfo: jsonb("hoa_info").$type<{
    hasHOA?: boolean;
    hoaName?: string;
    monthlyDues?: number;
    specialAssessments?: number;
    restrictions?: string[];
    contactInfo?: string;
  }>(),
  
  deedRestrictions: jsonb("deed_restrictions").$type<{
    hasRestrictions?: boolean;
    restrictions?: string[];
    easements?: string[];
    rightOfWay?: string;
  }>(),
  
  accessInfo: jsonb("access_info").$type<{
    hasLegalAccess?: boolean;
    accessType?: string; // paved, dirt, easement, none
    roadName?: string;
    maintenanceResponsibility?: string;
  }>(),
  
  utilitiesInfo: jsonb("utilities_info").$type<{
    electric?: { available: boolean; provider?: string; distanceFeet?: number };
    water?: { available: boolean; type?: string; provider?: string };
    sewer?: { available: boolean; type?: string };
    gas?: { available: boolean; provider?: string };
    internet?: { available: boolean; providers?: string[] };
  }>(),
  
  assignedTo: integer("assigned_to"),
  startedAt: timestamp("started_at").defaultNow(),
  completedAt: timestamp("completed_at"),
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
});

export const insertDueDiligenceChecklistSchema = createInsertSchema(dueDiligenceChecklists).omit({
  id: true,
  createdAt: true,
  updatedAt: true,
});
export type InsertDueDiligenceChecklist = z.infer<typeof insertDueDiligenceChecklistSchema>;
export type DueDiligenceChecklist = typeof dueDiligenceChecklists.$inferSelect;

// ============================================
// DOCUMENTS: TEMPLATES & E-SIGNATURES
// ============================================

export const documentTemplates = pgTable("document_templates", {
  id: serial("id").primaryKey(),
  organizationId: integer("organization_id").references(() => organizations.id),
  name: text("name").notNull(),
  type: text("type").notNull(), // purchase_agreement, quit_claim_deed, warranty_deed, assignment_contract, promissory_note, offer_letter
  category: text("category").notNull().default("closing"), // acquisition, closing, financing
  content: text("content").notNull(), // HTML/Markdown template with merge fields
  variables: jsonb("variables").$type<{
    name: string;
    description: string;
    type: string; // text, number, date, currency
    required: boolean;
    defaultValue?: string;
  }[]>(),
  isSystemTemplate: boolean("is_system_template").default(false),
  isActive: boolean("is_active").default(true),
  version: integer("version").default(1),
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
});

export const insertDocumentTemplateSchema = createInsertSchema(documentTemplates).omit({
  id: true,
  createdAt: true,
  updatedAt: true,
});
export type InsertDocumentTemplate = z.infer<typeof insertDocumentTemplateSchema>;
export type DocumentTemplate = typeof documentTemplates.$inferSelect;

export const generatedDocuments = pgTable("generated_documents", {
  id: serial("id").primaryKey(),
  organizationId: integer("organization_id").references(() => organizations.id).notNull(),
  templateId: integer("template_id").references(() => documentTemplates.id),
  dealId: integer("deal_id").references(() => deals.id),
  propertyId: integer("property_id").references(() => properties.id),
  leadId: integer("lead_id").references(() => leads.id),
  
  name: text("name").notNull(),
  type: text("type").notNull(),
  content: text("content"), // Generated content
  pdfUrl: text("pdf_url"),
  
  variables: jsonb("variables").$type<Record<string, string | number>>(),
  
  status: text("status").notNull().default("draft"), // draft, pending_signature, partially_signed, signed, final, archived, cancelled
  
  signers: jsonb("signers").$type<{
    id: string;
    name: string;
    email: string;
    role: string; // buyer, seller, witness, notary
    signedAt?: string;
    signatureUrl?: string;
    order?: number;
  }[]>(),
  
  esignProvider: text("esign_provider"), // docusign, hellosign, none
  esignEnvelopeId: text("esign_envelope_id"),
  esignStatus: text("esign_status"),
  
  sentAt: timestamp("sent_at"),
  completedAt: timestamp("completed_at"),
  signedAt: timestamp("signed_at"),
  expiresAt: timestamp("expires_at"),
  
  generatedBy: text("generated_by"), // userId who generated the document
  createdBy: integer("created_by"),
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
});

export const insertGeneratedDocumentSchema = createInsertSchema(generatedDocuments).omit({
  id: true,
  createdAt: true,
  updatedAt: true,
});
export type InsertGeneratedDocument = z.infer<typeof insertGeneratedDocumentSchema>;
export type GeneratedDocument = typeof generatedDocuments.$inferSelect;

// ============================================
// NATIVE E-SIGNATURES
// ============================================

export const signatures = pgTable("signatures", {
  id: serial("id").primaryKey(),
  organizationId: integer("organization_id").references(() => organizations.id).notNull(),
  documentId: integer("document_id").references(() => generatedDocuments.id),
  
  signerName: text("signer_name").notNull(),
  signerEmail: text("signer_email"),
  signerRole: text("signer_role").notNull().default("signer"), // buyer, seller, witness, notary, signer
  
  // Base64 encoded PNG signature image from HTML5 Canvas
  signatureData: text("signature_data").notNull(),
  signatureType: text("signature_type").notNull().default("drawn"), // drawn, typed, uploaded
  
  // IP and device info for audit trail
  ipAddress: text("ip_address"),
  userAgent: text("user_agent"),
  
  // Legal consent
  consentGiven: boolean("consent_given").notNull().default(true),
  consentText: text("consent_text"),

  // SHA-256 hash of the document content at the moment of signing.
  // Provides tamper-evidence: any later mutation of the document content
  // will not match this hash, preserving evidentiary value of the signature.
  documentContentHash: text("document_content_hash"),

  signedAt: timestamp("signed_at").defaultNow(),
  createdAt: timestamp("created_at").defaultNow(),
});

export const insertSignatureSchema = createInsertSchema(signatures).omit({
  id: true,
  signedAt: true,
  createdAt: true,
});
export type InsertSignature = z.infer<typeof insertSignatureSchema>;
export type Signature = typeof signatures.$inferSelect;

// ── E-SIGN Act §101(c)(1)(B) consumer-consent audit ──────────────────────
//
// E-SIGN requires that, BEFORE an electronic signature is used on a consumer
// transaction, the consumer affirmatively consent after being given five
// disclosures: (i) hardware/software requirements, (ii) right to receive
// paper copies and any fee, (iii) right to withdraw consent and any
// consequences, (iv) procedures for updating contact information, (v) scope
// statement (which records are covered). Without that capture, the electronic
// signature is arguably unenforceable in the originating state.
//
// This table records the consent event itself (separate from `signatures`
// because consent is per-user, not per-document, and we need an immutable
// evidentiary row even if the user later signs nothing). The user's row also
// carries esign_consented_at + esign_consent_version for fast lookup.
//
// External signers (no users row — HMAC-tokened signing) produce rows here
// keyed by signer_email + document_id so a regulator can trace the consent
// for a borrower we don't have a user account for.
export const signingConsentAudit = pgTable("signing_consent_audit", {
  id: serial("id").primaryKey(),
  // FK to users.id when the consenting party is an authenticated AcreOS
  // user. Null for external signers (HMAC-tokened signing flow); in that
  // case signer_email + document_id is the lookup key.
  userId: varchar("user_id"),
  organizationId: integer("organization_id").references(() => organizations.id),
  // External-signer fields — populated only when userId is null.
  signerEmail: text("signer_email"),
  documentId: integer("document_id").references(() => generatedDocuments.id),
  // Disclosure version pinned to the dialog text the user saw. Format
  // 'YYYY-MM-DD'; bumped when the disclosure copy materially changes.
  disclosureVersion: varchar("disclosure_version", { length: 32 }).notNull(),
  // The five §101(c) disclosure flags — TRUE on all five is the legal
  // minimum. We record them individually so a regulator can verify each
  // box was rendered + acknowledged, not just that "I consented" landed.
  consentedHardwareRequirements: boolean("consented_hardware_requirements").notNull().default(false),
  consentedPaperCopyRight: boolean("consented_paper_copy_right").notNull().default(false),
  consentedWithdrawalRight: boolean("consented_withdrawal_right").notNull().default(false),
  consentedContactUpdate: boolean("consented_contact_update").notNull().default(false),
  consentedScope: boolean("consented_scope").notNull().default(false),
  // IP + user-agent of the consent capture itself. Required for the
  // tamper-evidence chain — a regulator may compare this with the
  // signatures.ip_address row to verify the consent and the signature came
  // from the same device session.
  ipAddress: text("ip_address"),
  userAgent: text("user_agent"),
  consentedAt: timestamp("consented_at").notNull().defaultNow(),
}, (table) => [
  index("signing_consent_audit_user_idx").on(table.userId),
  index("signing_consent_audit_email_doc_idx").on(table.signerEmail, table.documentId),
]);
export const insertSigningConsentAuditSchema = createInsertSchema(signingConsentAudit).omit({
  id: true,
  consentedAt: true,
});
export type InsertSigningConsentAudit = z.infer<typeof insertSigningConsentAuditSchema>;
export type SigningConsentAudit = typeof signingConsentAudit.$inferSelect;

/**
 * Current version of the E-SIGN §101(c)(1)(B) disclosure text. Bump when
 * the dialog copy materially changes — the dialog re-fires for users whose
 * stored version is older than this. Format 'YYYY-MM-DD'.
 */
export const ESIGN_DISCLOSURE_VERSION = "2026-05-29";

// ============================================
// PHASE 5: PORTFOLIO, DOCUMENTS, CASH FLOW, COMPLIANCE
// ============================================

// Portfolio Monitoring Alerts - proactive alerts for owned properties
export const portfolioAlerts = pgTable("portfolio_alerts", {
  id: serial("id").primaryKey(),
  organizationId: integer("organization_id").references(() => organizations.id).notNull(),
  propertyId: integer("property_id").references(() => properties.id).notNull(),
  
  alertType: text("alert_type").notNull(), // tax_due, market_change, competitor_activity, maintenance, document_expiring, compliance
  severity: text("severity").notNull().default("medium"), // low, medium, high, critical
  
  title: text("title").notNull(),
  description: text("description"),
  
  // Alert details
  triggeredBy: text("triggered_by"), // system, scheduled, market_event
  triggerData: jsonb("trigger_data").$type<{
    previousValue?: any;
    currentValue?: any;
    threshold?: any;
    changePercent?: number;
    source?: string;
  }>(),
  
  // Status
  status: text("status").notNull().default("active"), // active, acknowledged, resolved, dismissed
  acknowledgedAt: timestamp("acknowledged_at"),
  acknowledgedBy: integer("acknowledged_by"),
  resolvedAt: timestamp("resolved_at"),
  resolution: text("resolution"),
  
  // Suggested actions
  suggestedActions: jsonb("suggested_actions").$type<Array<{
    action: string;
    priority: string;
    estimatedImpact?: string;
  }>>(),
  
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
});

// Document Intelligence - parsed documents
export const documentAnalysis = pgTable("document_analysis", {
  id: serial("id").primaryKey(),
  organizationId: integer("organization_id").references(() => organizations.id).notNull(),
  propertyId: integer("property_id").references(() => properties.id),
  dealId: integer("deal_id").references(() => deals.id),
  
  // Document info
  documentType: text("document_type").notNull(), // deed, contract, title_report, survey, note, mortgage, tax_bill, closing_statement
  documentName: text("document_name").notNull(),
  fileUrl: text("file_url"),
  fileHash: text("file_hash"), // for deduplication
  
  // Extraction status
  status: text("status").notNull().default("pending"), // pending, processing, completed, failed
  processedAt: timestamp("processed_at"),
  
  // Raw content
  rawText: text("raw_text"),
  ocrConfidence: numeric("ocr_confidence"),
  
  // Extracted data (varies by document type)
  extractedData: jsonb("extracted_data").$type<{
    // For deeds
    grantorName?: string;
    granteeName?: string;
    legalDescription?: string;
    recordingInfo?: { book?: string; page?: string; date?: string };
    considerationAmount?: number;
    
    // For contracts
    buyerName?: string;
    sellerName?: string;
    purchasePrice?: number;
    closingDate?: string;
    contingencies?: string[];
    deadlines?: Array<{ name: string; date: string }>;
    
    // For notes/mortgages
    principalAmount?: number;
    interestRate?: number;
    term?: number;
    paymentAmount?: number;
    maturityDate?: string;
    collateralDescription?: string;
    
    // For tax bills
    taxYear?: number;
    assessedValue?: number;
    taxAmount?: number;
    dueDate?: string;
    exemptions?: string[];
    
    // Common
    parties?: Array<{ name: string; role: string }>;
    dates?: Array<{ label: string; date: string }>;
    amounts?: Array<{ label: string; amount: number }>;
    signatures?: string[];
  }>(),
  
  // Key terms/clauses extracted
  keyTerms: jsonb("key_terms").$type<Array<{
    term: string;
    value: string;
    importance: string;
    pageNumber?: number;
  }>>(),
  
  // Risk analysis
  riskFlags: jsonb("risk_flags").$type<Array<{
    issue: string;
    severity: string;
    recommendation: string;
  }>>(),

  // The AI's summary of the document. Null until an analysis has written one.
  summary: text("summary"),
  
  // Version tracking
  version: integer("version").default(1),
  previousVersionId: integer("previous_version_id"),
  
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
});

// Cash Flow Forecasts - projected income/expenses
export const cashFlowForecasts = pgTable("cash_flow_forecasts", {
  id: serial("id").primaryKey(),
  organizationId: integer("organization_id").references(() => organizations.id).notNull(),
  noteId: integer("note_id").references(() => notes.id),
  propertyId: integer("property_id").references(() => properties.id),
  
  // Forecast period
  forecastDate: timestamp("forecast_date").notNull(),
  forecastPeriodMonths: integer("forecast_period_months").notNull().default(12),
  
  // Income projections
  projectedIncome: jsonb("projected_income").$type<Array<{
    month: string;
    expectedAmount: number;
    probability: number;
    source: string; // note_payment, interest, sale_proceeds
    notes?: string;
  }>>(),
  
  // Expense projections
  projectedExpenses: jsonb("projected_expenses").$type<Array<{
    month: string;
    amount: number;
    category: string; // taxes, insurance, maintenance, legal, marketing
    notes?: string;
  }>>(),
  
  // Summary metrics
  totalProjectedIncome: numeric("total_projected_income"),
  totalProjectedExpenses: numeric("total_projected_expenses"),
  netCashFlow: numeric("net_cash_flow"),
  
  // Risk analysis
  paymentRiskScore: integer("payment_risk_score"), // 0-100 (higher = more risky)
  riskFactors: jsonb("risk_factors").$type<Array<{
    factor: string;
    impact: string;
    mitigation?: string;
  }>>(),
  
  // Payment health for notes
  paymentHealth: jsonb("payment_health").$type<{
    onTimePayments: number;
    latePayments: number;
    missedPayments: number;
    averageDaysLate?: number;
    paymentPattern?: string; // consistent, declining, improving, erratic
    defaultProbability?: number;
  }>(),
  
  // AI insights
  insights: jsonb("insights").$type<Array<{
    type: string;
    message: string;
    urgency: string;
  }>>(),
  
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
});

// Compliance Rules - county-specific regulations
export const complianceRules = pgTable("compliance_rules", {
  id: serial("id").primaryKey(),
  
  // Jurisdiction
  state: text("state").notNull(),
  county: text("county"),
  municipality: text("municipality"),
  
  // Rule details
  ruleType: text("rule_type").notNull(), // subdivision, building, zoning, environmental, disclosure, recording, tax
  ruleName: text("rule_name").notNull(),
  ruleDescription: text("rule_description"),
  
  // Requirements
  requirements: jsonb("requirements").$type<Array<{
    requirement: string;
    mandatory: boolean;
    deadline?: string;
    fee?: number;
    authority?: string;
  }>>(),
  
  // Thresholds and triggers
  triggers: jsonb("triggers").$type<{
    acreageMin?: number;
    acreageMax?: number;
    transactionType?: string[];
    propertyType?: string[];
    useType?: string[];
    priceThreshold?: number;
  }>(),
  
  // Penalties
  penalties: jsonb("penalties").$type<{
    description: string;
    fineRange?: { min: number; max: number };
    otherConsequences?: string[];
  }>(),
  
  // References
  sourceUrl: text("source_url"),
  lastVerified: timestamp("last_verified"),
  effectiveDate: timestamp("effective_date"),
  expirationDate: timestamp("expiration_date"),
  
  isActive: boolean("is_active").default(true),
  
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
});

// Compliance Checks - property-specific compliance status
export const complianceChecks = pgTable("compliance_checks", {
  id: serial("id").primaryKey(),
  organizationId: integer("organization_id").references(() => organizations.id).notNull(),
  propertyId: integer("property_id").references(() => properties.id).notNull(),
  ruleId: integer("rule_id").references(() => complianceRules.id),
  
  // Check details
  checkType: text("check_type").notNull(),
  checkDescription: text("check_description"),
  
  // Status
  status: text("status").notNull().default("pending"), // pending, compliant, non_compliant, not_applicable, needs_review
  
  // Findings
  findings: jsonb("findings").$type<{
    isCompliant: boolean;
    issues?: string[];
    requiredActions?: string[];
    estimatedCost?: number;
    deadline?: string;
  }>(),
  
  // Resolution
  resolvedAt: timestamp("resolved_at"),
  resolutionNotes: text("resolution_notes"),
  
  // Review info
  lastCheckedAt: timestamp("last_checked_at"),
  nextCheckDue: timestamp("next_check_due"),
  checkedBy: text("checked_by"), // system or user id
  
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
});

export const insertPortfolioAlertSchema = createInsertSchema(portfolioAlerts).omit({
  id: true,
  createdAt: true,
  updatedAt: true,
});
export type InsertPortfolioAlert = z.infer<typeof insertPortfolioAlertSchema>;
export type PortfolioAlert = typeof portfolioAlerts.$inferSelect;

export const insertDocumentAnalysisSchema = createInsertSchema(documentAnalysis).omit({
  id: true,
  createdAt: true,
  updatedAt: true,
});
export type InsertDocumentAnalysis = z.infer<typeof insertDocumentAnalysisSchema>;
export type DocumentAnalysis = typeof documentAnalysis.$inferSelect;

export const insertCashFlowForecastSchema = createInsertSchema(cashFlowForecasts).omit({
  id: true,
  createdAt: true,
  updatedAt: true,
});
export type InsertCashFlowForecast = z.infer<typeof insertCashFlowForecastSchema>;
export type CashFlowForecast = typeof cashFlowForecasts.$inferSelect;

export const insertComplianceRuleSchema = createInsertSchema(complianceRules).omit({
  id: true,
  createdAt: true,
  updatedAt: true,
});
export type InsertComplianceRule = z.infer<typeof insertComplianceRuleSchema>;
export type ComplianceRule = typeof complianceRules.$inferSelect;

export const insertComplianceCheckSchema = createInsertSchema(complianceChecks).omit({
  id: true,
  createdAt: true,
  updatedAt: true,
});
export type InsertComplianceCheck = z.infer<typeof insertComplianceCheckSchema>;
export type ComplianceCheck = typeof complianceChecks.$inferSelect;

// ============================================
// PHASE 6: BUYER MATCHING, QUALIFICATION, DISPOSITION
// ============================================

// Buyer Profiles - ideal buyer characteristics for matching
export const buyerProfiles = pgTable("buyer_profiles", {
  id: serial("id").primaryKey(),
  organizationId: integer("organization_id").references(() => organizations.id).notNull(),
  leadId: integer("lead_id").references(() => leads.id),
  
  // Profile type
  profileType: text("profile_type").notNull().default("individual"), // individual, investor, developer, builder
  
  // Property preferences
  preferences: jsonb("preferences").$type<{
    minAcreage?: number;
    maxAcreage?: number;
    minPrice?: number;
    maxPrice?: number;
    states?: string[];
    counties?: string[];
    zoningTypes?: string[];
    useTypes?: string[]; // residential, commercial, agricultural, recreational
    roadAccess?: string[];
    utilities?: string[];
    terrainTypes?: string[];
    waterFeatures?: boolean;
  }>(),
  
  // Financial capacity
  financialInfo: jsonb("financial_info").$type<{
    budget?: number;
    preApproved?: boolean;
    preApprovalAmount?: number;
    financingType?: string; // cash, owner_finance, conventional, hard_money
    downPaymentCapacity?: number;
    monthlyPaymentCapacity?: number;
    creditScoreRange?: string;
  }>(),
  
  // Buyer intent
  intent: jsonb("intent").$type<{
    purchaseTimeline?: string; // immediate, 1_month, 3_months, 6_months, just_looking
    primaryUse?: string;
    investmentGoal?: string; // flip, hold, develop, recreation
    urgency?: number; // 1-10
    previousPurchases?: number;
  }>(),
  
  // Engagement history
  engagement: jsonb("engagement").$type<{
    propertiesViewed?: number[];
    propertiesFavorited?: number[];
    inquiriesMade?: number;
    lastContactDate?: string;
    preferredContactMethod?: string;
    responsiveness?: string; // high, medium, low
  }>(),
  
  // AI-computed scores
  qualificationScore: integer("qualification_score"), // 0-100
  matchConfidence: integer("match_confidence"), // 0-100 overall match quality
  
  isActive: boolean("is_active").default(true),
  
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
});

// Buyer-Property Matches - AI-generated matches
export const buyerPropertyMatches = pgTable("buyer_property_matches", {
  id: serial("id").primaryKey(),
  organizationId: integer("organization_id").references(() => organizations.id).notNull(),
  buyerProfileId: integer("buyer_profile_id").references(() => buyerProfiles.id).notNull(),
  propertyId: integer("property_id").references(() => properties.id).notNull(),
  
  // Match quality
  matchScore: integer("match_score").notNull(), // 0-100
  matchFactors: jsonb("match_factors").$type<{
    priceMatch: number; // 0-100
    sizeMatch: number;
    locationMatch: number;
    zoningMatch: number;
    featureMatch: number;
    financingMatch: number;
  }>(),
  
  // Match details
  matchReasons: jsonb("match_reasons").$type<string[]>(),
  potentialConcerns: jsonb("potential_concerns").$type<string[]>(),
  suggestedPitch: text("suggested_pitch"),
  
  // Status
  status: text("status").notNull().default("pending"), // pending, presented, interested, not_interested, purchased
  presentedAt: timestamp("presented_at"),
  buyerResponse: text("buyer_response"),

  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
}, (table) => [
  index("buyer_property_match_buyer_idx").on(table.buyerProfileId),
  index("buyer_property_match_prop_idx").on(table.propertyId),
  index("buyer_property_match_org_idx").on(table.organizationId),
]);

// Buyer Qualifications - pre-screening results
export const buyerQualifications = pgTable("buyer_qualifications", {
  id: serial("id").primaryKey(),
  organizationId: integer("organization_id").references(() => organizations.id).notNull(),
  buyerProfileId: integer("buyer_profile_id").references(() => buyerProfiles.id).notNull(),
  
  // Qualification checks
  checks: jsonb("checks").$type<{
    financialVerified?: boolean;
    identityVerified?: boolean;
    proofOfFunds?: boolean;
    preApprovalLetter?: boolean;
    references?: boolean;
    backgroundCheck?: boolean;
  }>(),
  
  // Financing readiness
  financingReadiness: jsonb("financing_readiness").$type<{
    cashAvailable?: number;
    preApprovalStatus?: string;
    creditStatus?: string;
    debtToIncome?: number;
    downPaymentReady?: boolean;
    ownerFinanceEligible?: boolean;
  }>(),
  
  // AI assessment
  assessment: jsonb("assessment").$type<{
    overallScore: number;
    strengths: string[];
    concerns: string[];
    recommendations: string[];
    riskLevel: string;
    closingProbability: number;
  }>(),
  
  // Qualification status
  status: text("status").notNull().default("pending"), // pending, qualified, conditionally_qualified, not_qualified
  qualifiedAt: timestamp("qualified_at"),
  qualifiedBy: text("qualified_by"), // system or user
  
  notes: text("notes"),
  
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
});

// Disposition Recommendations - optimal selling strategies
export const dispositionRecommendations = pgTable("disposition_recommendations", {
  id: serial("id").primaryKey(),
  organizationId: integer("organization_id").references(() => organizations.id).notNull(),
  propertyId: integer("property_id").references(() => properties.id).notNull(),
  
  // Recommended strategy
  strategy: text("strategy").notNull(), // list_retail, sell_wholesale, owner_finance, auction, hold
  confidence: integer("confidence").notNull(), // 0-100
  
  // Price recommendations
  pricing: jsonb("pricing").$type<{
    recommendedPrice: number;
    priceRange: { min: number; max: number };
    marketComps: Array<{ address: string; price: number; soldDate?: string }>;
    pricePerAcre: number;
    daysToSellEstimate: number;
  }>(),
  
  // Channel recommendations
  channels: jsonb("channels").$type<Array<{
    channel: string; // mls, facebook, craigslist, landwatch, direct_mail, buyer_list
    priority: number;
    estimatedReach: number;
    estimatedCost: number;
    notes?: string;
  }>>(),
  
  // Timing recommendations
  timing: jsonb("timing").$type<{
    optimalListDate: string;
    seasonality: string;
    marketTrend: string;
    urgencyScore: number;
    holdRecommendation?: string;
  }>(),
  
  // Target buyer profile
  targetBuyer: jsonb("target_buyer").$type<{
    profileType: string;
    likelyUseCase: string;
    financingPreference: string;
    keyFeaturesToHighlight: string[];
  }>(),
  
  // Owner financing terms if recommended
  ownerFinanceTerms: jsonb("owner_finance_terms").$type<{
    downPaymentPercent: number;
    interestRate: number;
    termMonths: number;
    monthlyPayment: number;
    totalValue: number;
  }>(),
  
  // ROI analysis
  roiAnalysis: jsonb("roi_analysis").$type<{
    acquisitionCost: number;
    holdingCosts: number;
    sellingCosts: number;
    netProfit: number;
    roi: number;
    annualizedReturn: number;
  }>(),
  
  // Alternative strategies
  alternatives: jsonb("alternatives").$type<Array<{
    strategy: string;
    expectedValue: number;
    pros: string[];
    cons: string[];
  }>>(),
  
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
});

export const insertBuyerProfileSchema = createInsertSchema(buyerProfiles).omit({
  id: true,
  createdAt: true,
  updatedAt: true,
});
export type InsertBuyerProfile = z.infer<typeof insertBuyerProfileSchema>;
export type BuyerProfile = typeof buyerProfiles.$inferSelect;

export const insertBuyerPropertyMatchSchema = createInsertSchema(buyerPropertyMatches).omit({
  id: true,
  createdAt: true,
  updatedAt: true,
});
export type InsertBuyerPropertyMatch = z.infer<typeof insertBuyerPropertyMatchSchema>;
export type BuyerPropertyMatch = typeof buyerPropertyMatches.$inferSelect;

export const insertBuyerQualificationSchema = createInsertSchema(buyerQualifications).omit({
  id: true,
  createdAt: true,
  updatedAt: true,
});
export type InsertBuyerQualification = z.infer<typeof insertBuyerQualificationSchema>;
export type BuyerQualification = typeof buyerQualifications.$inferSelect;

export const insertDispositionRecommendationSchema = createInsertSchema(dispositionRecommendations).omit({
  id: true,
  createdAt: true,
  updatedAt: true,
});
export type InsertDispositionRecommendation = z.infer<typeof insertDispositionRecommendationSchema>;
export type DispositionRecommendation = typeof dispositionRecommendations.$inferSelect;

// ============================================
// DEAL ROOM MESSAGES & DOCUMENTS (Tasks 45-52)
// ============================================

// Deal Room Messages — real-time chat within a deal room
export const dealRoomMessages = pgTable("deal_room_messages", {
  id: serial("id").primaryKey(),
  dealRoomId: integer("deal_room_id").references(() => dealRooms.id).notNull(),
  senderId: text("sender_id").notNull(), // user/org ID string
  senderName: text("sender_name").notNull(),
  content: text("content").notNull(),
  messageType: text("message_type").notNull().default("text"), // text | system | document
  attachmentUrl: text("attachment_url"),
  isRead: boolean("is_read").notNull().default(false),
  createdAt: timestamp("created_at").defaultNow(),
}, (table) => [
  index("deal_room_messages_room_idx").on(table.dealRoomId),
  index("deal_room_messages_created_idx").on(table.createdAt),
]);

export const insertDealRoomMessageSchema = createInsertSchema(dealRoomMessages).omit({ id: true, createdAt: true });
export type InsertDealRoomMessage = z.infer<typeof insertDealRoomMessageSchema>;
export type DealRoomMessage = typeof dealRoomMessages.$inferSelect;

// Deal Room Documents — versioned file storage per deal room
export const dealRoomDocuments = pgTable("deal_room_documents", {
  id: serial("id").primaryKey(),
  dealRoomId: integer("deal_room_id").references(() => dealRooms.id).notNull(),
  uploadedBy: text("uploaded_by").notNull(), // user/org ID string
  fileName: text("file_name").notNull(),
  fileUrl: text("file_url").notNull(),
  fileSize: integer("file_size"), // bytes
  mimeType: text("mime_type"),
  version: integer("version").notNull().default(1),
  previousVersionId: integer("previous_version_id"), // self-reference via ID for version chain
  accessControl: jsonb("access_control").$type<{ allowedUserIds: string[] }>().notNull().default({ allowedUserIds: [] }),
  createdAt: timestamp("created_at").defaultNow(),
}, (table) => [
  index("deal_room_documents_room_idx").on(table.dealRoomId),
  index("deal_room_documents_file_idx").on(table.dealRoomId, table.fileName),
]);

export const insertDealRoomDocumentSchema = createInsertSchema(dealRoomDocuments).omit({ id: true, createdAt: true });
export type InsertDealRoomDocument = z.infer<typeof insertDealRoomDocumentSchema>;
export type DealRoomDocument = typeof dealRoomDocuments.$inferSelect;
