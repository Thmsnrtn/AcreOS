/**
 * direct-mail — extracted from the shared/schema.ts monolith on 2026-12-17
 * (DEFECT-0048, batch 3) and re-exported through that barrel, so every
 * `import { … } from "@shared/schema"` is unchanged. Theme: direct-mail sender identities, orders and pieces, campaign variants and leads.
 * Sections, verbatim:
 *   - MAIL SENDER IDENTITIES (Direct Mail Return Addresses)
 *   - MAILING ORDERS (Direct Mail Campaign Orders)
 *   - MAILING ORDER PIECES (Individual Mail Pieces)
 *   - CAMPAIGN VARIANTS (A/B Test Framework)
 *   - CAMPAIGN LEADS
 *
 * Monolith tables are imported from "../schema" and used only lazily
 * (inside references(() => …) or a table's index callback); the barrel's
 * `export *` is hoisted, so this module evaluates before the monolith's body
 * and must never read one eagerly. Nothing in the monolith reads this
 * module's tables eagerly either.
 */
import { boolean, integer, jsonb, pgTable, primaryKey, serial, text, timestamp, uniqueIndex } from "drizzle-orm/pg-core";
import { createInsertSchema } from "../db/createInsertSchema";
import { z } from "zod";
import { campaigns, leads, organizations } from "../schema";

// ============================================
// MAIL SENDER IDENTITIES (Direct Mail Return Addresses)
// ============================================

export const mailSenderIdentities = pgTable("mail_sender_identities", {
  id: serial("id").primaryKey(),
  organizationId: integer("organization_id").references(() => organizations.id).notNull(),
  
  name: text("name").notNull(), // Display name e.g. "Main Office", "Marketing HQ"
  companyName: text("company_name").notNull(),
  addressLine1: text("address_line_1").notNull(),
  addressLine2: text("address_line_2"),
  city: text("city").notNull(),
  state: text("state").notNull(),
  zipCode: text("zip_code").notNull(),
  country: text("country").notNull().default("US"),
  
  lobAddressId: text("lob_address_id"), // Lob's address object ID after verification
  
  status: text("status").notNull().default("draft"), // draft, pending_verification, verified, failed
  verificationDetails: jsonb("verification_details").$type<{
    deliverability?: string;
    deliverabilityAnalysis?: {
      dpvConfirmation?: string;
      dpvCmra?: string;
      dpvVacant?: string;
      dpvFootnotes?: string[];
    };
    components?: {
      primaryNumber?: string;
      streetPredirection?: string;
      streetName?: string;
      streetSuffix?: string;
      city?: string;
      state?: string;
      zipCode?: string;
      zipCodePlus4?: string;
    };
    errorMessage?: string;
  }>(),
  verifiedAt: timestamp("verified_at"),
  
  isDefault: boolean("is_default").default(false),
  isActive: boolean("is_active").default(true),
  
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
});

export const insertMailSenderIdentitySchema = createInsertSchema(mailSenderIdentities).omit({
  id: true,
  createdAt: true,
  updatedAt: true,
  verifiedAt: true,
  lobAddressId: true,
  verificationDetails: true,
  // Only the address check sets it: a new address starts as the column default, "draft".
  status: true,
});
export type InsertMailSenderIdentity = z.infer<typeof insertMailSenderIdentitySchema>;
/** What a customer may change on a saved return address. */
export const editMailSenderIdentitySchema = insertMailSenderIdentitySchema.omit({ organizationId: true }).partial();
export type EditMailSenderIdentity = z.infer<typeof editMailSenderIdentitySchema>;
export type MailSenderIdentity = typeof mailSenderIdentities.$inferSelect;

// ============================================
// MAILING ORDERS (Direct Mail Campaign Orders)
// ============================================

export const mailingOrders = pgTable("mailing_orders", {
  id: serial("id").primaryKey(),
  organizationId: integer("organization_id").references(() => organizations.id).notNull(),
  campaignId: integer("campaign_id").references(() => campaigns.id),
  
  mailSenderIdentityId: integer("mail_sender_identity_id").references(() => mailSenderIdentities.id),
  
  returnAddressSnapshot: jsonb("return_address_snapshot").$type<{
    companyName: string;
    addressLine1: string;
    addressLine2?: string;
    city: string;
    state: string;
    zipCode: string;
    country: string;
  }>(),
  
  mailType: text("mail_type").notNull(), // letter, postcard, check
  templateId: text("template_id"), // Lob template ID if using templates
  
  totalPieces: integer("total_pieces").notNull().default(0),
  sentPieces: integer("sent_pieces").notNull().default(0),
  failedPieces: integer("failed_pieces").notNull().default(0),
  
  costPerPiece: integer("cost_per_piece").notNull().default(0), // In cents
  totalCost: integer("total_cost").notNull().default(0), // In cents
  creditsUsed: integer("credits_used").notNull().default(0),
  
  status: text("status").notNull().default("draft"), // draft, processing, sending, completed, failed, cancelled
  
  lobJobIds: jsonb("lob_job_ids").$type<string[]>(),
  
  errorMessage: text("error_message"),

  // The client's Idempotency-Key for the send that opened this order
  // (migration 0259). Claimed before any credit moves, so a retry of the SAME
  // send — even one arriving while the first is still printing — finds this
  // order instead of opening a second one. NULL for orders opened before.
  operationKey: text("operation_key"),
  
  startedAt: timestamp("started_at"),
  completedAt: timestamp("completed_at"),
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
}, (table) => [
  uniqueIndex("mailing_orders_org_operation_uidx").on(table.organizationId, table.operationKey),
]);

export const insertMailingOrderSchema = createInsertSchema(mailingOrders).omit({
  id: true,
  createdAt: true,
  updatedAt: true,
  sentPieces: true,
  failedPieces: true,
  startedAt: true,
  completedAt: true,
  lobJobIds: true,
});
export type InsertMailingOrder = z.infer<typeof insertMailingOrderSchema>;
export type MailingOrder = typeof mailingOrders.$inferSelect;

// ============================================
// MAILING ORDER PIECES (Individual Mail Pieces)
// ============================================

/** `mailing_order_pieces.status` of a piece sent in test mode or simulated: nothing was printed. */
export const TEST_MAIL_PIECE_STATUS = "test";
/** The provider's answer was lost (timeout, 5xx): the piece may have been printed and billed. */
export const UNCONFIRMED_MAIL_PIECE_STATUS = "unconfirmed";

export const mailingOrderPieces = pgTable("mailing_order_pieces", {
  id: serial("id").primaryKey(),
  mailingOrderId: integer("mailing_order_id").references(() => mailingOrders.id).notNull(),
  leadId: integer("lead_id").references(() => leads.id),
  
  recipientName: text("recipient_name").notNull(),
  recipientAddressLine1: text("recipient_address_line_1").notNull(),
  recipientAddressLine2: text("recipient_address_line_2"),
  recipientCity: text("recipient_city").notNull(),
  recipientState: text("recipient_state").notNull(),
  recipientZipCode: text("recipient_zip_code").notNull(),
  
  lobMailId: text("lob_mail_id"), // Lob's letter/postcard ID
  lobUrl: text("lob_url"), // Preview URL from Lob

  // Attribution tracking — unique 8-char code tied to this mail piece
  trackingCode: text("tracking_code").unique(),

  status: text("status").notNull().default("pending"), // pending, processing, mailed, in_transit, delivered, returned, failed, unconfirmed (may have printed), test (printed nothing)
  
  trackingEvents: jsonb("tracking_events").$type<Array<{
    type: string;
    name: string;
    location?: string;
    timestamp: string;
  }>>(),
  
  expectedDeliveryDate: timestamp("expected_delivery_date"),
  
  errorMessage: text("error_message"),
  
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
});

export const insertMailingOrderPieceSchema = createInsertSchema(mailingOrderPieces).omit({
  id: true,
  createdAt: true,
  updatedAt: true,
  lobMailId: true,
  lobUrl: true,
  trackingEvents: true,
  expectedDeliveryDate: true,
});
export type InsertMailingOrderPiece = z.infer<typeof insertMailingOrderPieceSchema>;
export type MailingOrderPiece = typeof mailingOrderPieces.$inferSelect;

// ============================================
// CAMPAIGN VARIANTS (A/B Test Framework)
// ============================================

// Lightweight per-campaign variant table for A/B split testing
export const campaignVariants = pgTable("campaign_variants", {
  id: serial("id").primaryKey(),
  campaignId: integer("campaign_id").references(() => campaigns.id).notNull(),
  name: text("name").notNull(), // "Variant A", "Variant B"
  subject: text("subject"),
  body: text("body"),
  trafficSplit: integer("traffic_split").default(50), // percentage of audience (0-100)
  sentCount: integer("sent_count").default(0),
  openCount: integer("open_count").default(0),
  clickCount: integer("click_count").default(0),
  responseCount: integer("response_count").default(0),
  isWinner: boolean("is_winner").default(false),
  createdAt: timestamp("created_at").defaultNow(),
});

export const insertCampaignVariantSchema = createInsertSchema(campaignVariants).omit({ id: true, createdAt: true });
export type CampaignVariant = typeof campaignVariants.$inferSelect;
export type InsertCampaignVariant = z.infer<typeof insertCampaignVariantSchema>;

// ============================================
// CAMPAIGN LEADS
// ============================================

export const campaignLeads = pgTable("campaign_leads", {
  id: serial("id").primaryKey(),
  campaignId: integer("campaign_id").notNull(),
  leadId: integer("lead_id").notNull(),
  organizationId: integer("organization_id").notNull(),
  status: text("status").notNull().default("pending"),
  scheduledAt: timestamp("scheduled_at"),
  touchNumber: integer("touch_number").default(1),
  createdAt: timestamp("created_at").defaultNow(),
});
export type CampaignLead = typeof campaignLeads.$inferSelect;
