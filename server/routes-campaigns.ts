import type { Express } from "express";
import { isOutreachLanguage, OUTREACH_LANGUAGES } from "@shared/outreach/outreachLanguage";
import { campaignEngagementNotTrackedSentence } from "@shared/outreach/campaignEngagement";
import { campaignReplyRate } from "@shared/outreach/campaignReplies";
import { listLoggedReplies, withLoggedReplies } from "./storage/campaignReplies";
import { z } from "zod";
import crypto from "crypto";
import {
  insertCampaignSchema, insertCampaignResponseSchema,
  insertCampaignSequenceSchema, insertSequenceStepSchema,
  insertTargetCountySchema,
  campaignVariants,
} from "@shared/schema";

// Task #202: Partial update schemas derived from insert schemas
// A campaign's tenant is not editable. `insertCampaignSchema` omits only
// id/createdAt/updatedAt, so `.partial()` accepted `organizationId` and
// PUT /api/campaigns/:id passed it straight to the update — letting a caller
// move a campaign into another organization (2026-09-04).
// The edit is a list of what a person may change, not of what they may not: the
// counters, the spend, the tracking code and the channel are the send's to
// write, and an edit that carried one rewrote the campaign's history.
const updateCampaignSchema = insertCampaignSchema.partial().omit({ organizationId: true })
  .pick({ name: true, subject: true, content: true, language: true, mediaUrls: true, scheduledDate: true, budget: true })
  .extend({ status: z.enum(["draft", "active", "paused"]).optional() })
  .strict();
/** The mail pieces a campaign can be printed as. */
const mailPieceType = z.enum(["postcard_4x6", "postcard_6x9", "postcard_6x11", "letter_1_page"]);
/** What a recipient reads. Once somebody has received it, it is a record. */
const CAMPAIGN_COPY_FIELDS = ["subject", "content", "language", "mediaUrls"] as const;
const updateTargetCountySchema = insertTargetCountySchema.partial();
const updateCampaignSequenceSchema = insertCampaignSequenceSchema.partial();
const updateSequenceStepSchema = insertSequenceStepSchema.partial();
/** The whole list of steps, as the edit dialog saves it; `id` is there on a step that was already saved. */
const sequenceStepDraftsSchema = z.array(
  insertSequenceStepSchema.omit({ sequenceId: true, stepNumber: true }).extend({ id: z.number().int().positive().optional() }),
).min(1, "A sequence needs at least one step");
import { isAuthenticated } from "./auth";
import { getOrCreateOrg } from "./middleware/getOrCreateOrg";
import { requirePermission } from "./utils/permissions";
import { createSequenceWithSteps, saveSequenceWithSteps, StepRemovalRefused } from "./storage/sequenceEdits";
import { Errors, sendError, sendErrorWithFields } from "./utils/errors";
import { refuseCreditShortage } from "./utils/firstRunRefusals";
import { getOrganizationId, type AuthenticatedRequest } from "./types/request";
import { logger } from "./utils/logger";
import { checkUsageLimit } from "./services/usageLimits";
import { usageLimitGate, refusePlanLimit, aiByokThresholdGate } from "./middleware/usageLimitGate";
import { countPaxMessage, type PaxMessage } from "./services/paxMessageCount";
import { usageMeteringService, creditService } from "./services/credits";
import { createRateLimiter, RATE_LIMIT_CONFIGS } from "./middleware/rateLimit";
import { idempotencyMiddleware } from "./middleware/idempotency";
import { storage, db } from "./storage";
import { eq, sql, and, gte, desc, notInArray } from "drizzle-orm";
import type { PrimaryDb } from "./db";
import { leads, deals, properties, campaignResponses, campaignDeliveryEvents, mailingOrders, TEST_MAIL_PIECE_STATUS, UNCONFIRMED_MAIL_PIECE_STATUS } from "@shared/schema";
import { shouldSimulate, recordSimulatedAction } from "./utils/simulationMode";
import { sendOrgSMS, orgHasConnectedSmsIdentity } from "./services/smsService";
import { salutationName } from "@shared/parcel/ownerName";
import { campaignCopyRefusal, fillMergeTokens } from "@shared/outreach/campaignMergeTokens";
import { AB_TESTS_NOT_RUN, AB_TEST_NO_SENDS, abTestHasSends } from "@shared/outreach/abTests";
import { mailCopyHtml, mailCopyIsPersonal, postcardBackHtml } from "@shared/outreach/campaignMailMerge";
import { customerCopyToHtml, escapeHtmlText, isHtmlCopy } from "@shared/outreach/plainTextHtml";
import { addLeftOut, chooseMailRecipients, dedupeCounts, leftOutSentence, mailCopyRefusal, mailReallyPrints, notMailedReason, pricedLetter, quoteMail, type LeftOut } from "./services/campaignMail";
import { finishMailOrder, mailOrderChargeKey, mailPieceKey, mailPieceRefundKey, settleMailPiece, startMailPieces, stopMailOrder, takeMailPiece } from "./services/campaignMailProgress";
import { CAMPAIGN_SEND_PRICE_CREDITS } from "./services/sendPricing";
import { leadReplyToAddress } from "./services/leadReplyTo";
import { startEnrollment } from "./services/sequenceEnrollment";
import { clock } from "./utils/clock";
import { assignedLeadScopeForRequest } from "./utils/assignedLeadScope";
import { aboutLeadInScope, rowsInLeadScope } from "./storage/leadScope";
import { routeParam } from "./utils/routeParams";

// Delivery-event statuses that record a send which did NOT happen. They are on
// the timeline for the operator, but they are not deliveries, so they never
// block a retry as "already sent".
const NOT_DELIVERED_STATUSES = ["failed", "skipped", "deferred"] as const;

/** How long a mailing may take before its request is answered as under way. The browser gives up at 30 seconds. */
const MAIL_ANSWER_AFTER_MS = 20_000;
const recipientNameOf = (lead: { firstName: string | null; lastName: string | null }) =>
  `${lead.firstName || ''} ${lead.lastName || ''}`.trim() || 'Property Owner';

export function registerCampaignRoutes(app: Express): void {
  const api = app;

  // CAMPAIGNS (Marketing)
  // ============================================
  
  api.get("/api/campaigns", isAuthenticated, getOrCreateOrg, async (req, res) => {
    const org = req.organization;
    const campaigns = await storage.getCampaigns(org.id);
    res.json(await withLoggedReplies(org.id, campaigns));
  });
  
  // analytics — registered BEFORE /api/campaigns/:id so the literal path wins (2026-07-11 route-order sweep).
  api.get("/api/campaigns/analytics", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const { campaignOptimizerService } = await import("./services/campaignOptimizer");
      const analytics = await campaignOptimizerService.getCampaignAnalytics(org.id);
      res.json(analytics);
    } catch (error: any) {
      Errors.internal(res, error instanceof Error ? error : new Error(error.message || "Failed to get campaign analytics"));
    }
  });

  // overlap-report — registered BEFORE /api/campaigns/:id so the literal path wins (2026-07-11 route-order sweep).
  // GET /api/campaigns/overlap-report
  api.get("/api/campaigns/overlap-report", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const { campaignOverlapDetector } = await import("./services/campaignOverlapDetector");
      const org = req.organization;
      const report = await campaignOverlapDetector.generateOverlapReport(org.id, await assignedLeadScopeForRequest(req));
      res.json(report);
    } catch (e: any) {
      Errors.internal(res, e instanceof Error ? e : new Error(e.message));
    }
  });

  api.get("/api/campaigns/:id", isAuthenticated, getOrCreateOrg, async (req, res) => {
    const org = req.organization;
    const campaign = await storage.getCampaign(org.id, Number(routeParam(req.params.id)));
    if (!campaign) return Errors.notFound(res, "Campaign");
    const [withReplies] = await withLoggedReplies(org.id, [campaign]);
    res.json(withReplies);
  });

  api.post("/api/campaigns", isAuthenticated, getOrCreateOrg, requirePermission("canCreateCampaign"), usageLimitGate("campaigns"), async (req, res) => {
    try {
      const org = req.organization;
      const trackingCode = storage.generateTrackingCode();
      // The wizard submits untouched optional numeric/date inputs as "" —
      // Postgres rejects '' for numeric/timestamp columns and the raw insert
      // error surfaced as a bare 500 (WS1 interactive pass, 2026-07-07).
      const body: Record<string, unknown> = { ...req.body };
      for (const key of ["budget", "scheduledDate", "completedDate"]) {
        if (body[key] === "") body[key] = null;
      }
      // W5b: the campaign's language is the customer's choice and one of the
      // languages RangeMeridian ships checks for (shared/outreach/outreachLanguage.ts).
      if (body.language === "" || body.language === undefined) body.language = null;
      if (body.language !== null && !isOutreachLanguage(body.language)) {
        return Errors.badRequest(res, `language must be one of ${OUTREACH_LANGUAGES.join(", ")}`);
      }
      const input = insertCampaignSchema.parse({
        ...body,
        organizationId: org.id,
        trackingCode
      });
      const campaign = await storage.createCampaign(input);
      
      const user = req.user;
      const userId = user?.id || user?.id;
      await storage.createAuditLogEntry({
        organizationId: org.id,
        userId,
        action: "create",
        entityType: "campaign",
        entityId: campaign.id,
        changes: { after: input, fields: Object.keys(input) },
        ipAddress: req.ip || req.socket?.remoteAddress,
        userAgent: req.headers["user-agent"],
      });
      
      res.status(201).json(campaign);
    } catch (err) {
      if (err instanceof z.ZodError) {
        return Errors.badRequest(res, err.issues[0].message);
      }
      throw err;
    }
  });

  // Get responses for a specific campaign
  api.get("/api/campaigns/:id/responses", isAuthenticated, getOrCreateOrg, async (req, res) => {
    const org = req.organization;
    const campaignId = Number(routeParam(req.params.id));
    const campaign = await storage.getCampaign(org.id, campaignId);
    if (!campaign) return Errors.notFound(res, "Campaign");

    const responses = await storage.getCampaignResponses(org.id, campaignId);
    res.json(responses);
  });

  // C2 receipts (experience-legibility.md): the rows behind a campaign's
  // "Sent" number — every delivery event with the lead it went to. The
  // aggregate counts and this list read the same table, so the number and
  // its evidence can never disagree.
  api.get("/api/campaigns/:id/delivery-events", isAuthenticated, getOrCreateOrg, async (req, res) => {
    const org = req.organization;
    const campaignId = Number(routeParam(req.params.id));
    if (!Number.isFinite(campaignId)) return Errors.badRequest(res, "Invalid campaign ID");
    const campaign = await storage.getCampaign(org.id, campaignId);
    if (!campaign) return Errors.notFound(res, "Campaign");
    try {
      const rows = await db
        .select({
          at: campaignDeliveryEvents.sentAt,
          channel: campaignDeliveryEvents.channel,
          status: campaignDeliveryEvents.status,
          leadFirst: leads.firstName,
          leadLast: leads.lastName,
          leadId: campaignDeliveryEvents.leadId,
        })
        .from(campaignDeliveryEvents)
        .leftJoin(leads, eq(campaignDeliveryEvents.leadId, leads.id))
        .where(and(eq(campaignDeliveryEvents.campaignId, campaignId), aboutLeadInScope(org.id, await assignedLeadScopeForRequest(req), campaignDeliveryEvents.leadId)))
        .orderBy(desc(campaignDeliveryEvents.sentAt))
        .limit(100);
      res.json({
        campaignId,
        rows: rows.map((r) => ({
          at: r.at ? new Date(r.at).toISOString() : null,
          channel: r.channel,
          status: r.status,
          leadId: r.leadId,
          leadName: [r.leadFirst, r.leadLast].filter(Boolean).join(" ") || null,
        })),
      });
    } catch (error) {
      Errors.internal(res, error instanceof Error ? error : new Error(String(error)));
    }
  });

  // Get campaign analytics with response data
  api.get("/api/campaigns/:id/analytics", isAuthenticated, getOrCreateOrg, async (req, res) => {
    const org = req.organization;
    const campaignId = Number(routeParam(req.params.id));
    const campaign = await storage.getCampaign(org.id, campaignId);
    if (!campaign) return Errors.notFound(res, "Campaign");

    // The count, the list and the campaign row are one read, so they agree.
    // A person limited to their leads gets the campaign's figures and only their own leads' replies.
    const replies = await listLoggedReplies(org.id, campaignId);
    const responsesCount = replies.length;
    const responses = (await rowsInLeadScope(org.id, await assignedLeadScopeForRequest(req), replies, (r) => r.leadId)).map((r) => ({
      id: r.leadId,
      channel: r.channel,
      responseDate: r.at,
      content: r.content,
      isAttributed: true,
      contactName: null,
      contactEmail: null,
      contactPhone: null,
    }));

    // Delivery event status breakdown
    let deliveryBreakdown: Record<string, number> = {};
    try {
      const deliveryRows = await db.select({
        status: campaignDeliveryEvents.status,
        count: sql<number>`count(*)::int`,
      })
        .from(campaignDeliveryEvents)
        .where(eq(campaignDeliveryEvents.campaignId, campaignId))
        .groupBy(campaignDeliveryEvents.status);
      for (const row of deliveryRows) {
        deliveryBreakdown[row.status] = row.count;
      }
    } catch { /* table may not exist yet */ }

    // Delivered, opened and clicked are NOT here: nothing writes those
    // counters (see shared/outreach/campaignEngagement.ts), so they would read
    // a 0 nothing measured. The funnel carries only the stages that are
    // counted; `notTracked` says which ones are missing and why.
    const sent = campaign.totalSent || 0;
    const spent = Number(campaign.spent || 0);
    
    const responseRate = campaignReplyRate(responsesCount, sent);
    // No recorded spend or no logged reply: the cost is unknown, not $0.00.
    const costPerResponse = responsesCount > 0 && spent > 0 ? spent / responsesCount : null;
    
    const dealsFromCampaign = await db.select({ count: sql<number>`count(*)::int` })
      .from(deals)
      .innerJoin(properties, eq(deals.propertyId, properties.id))
      .innerJoin(leads, eq(properties.sellerId, leads.id))
      .where(eq(leads.sourceCampaignId, campaignId));
    
    const dealCount = dealsFromCampaign[0]?.count || 0;
    const costPerAcquisition = dealCount > 0 && spent > 0 ? spent / dealCount : null;
    
    res.json({
      campaign: { ...campaign, totalResponded: responsesCount },
      metrics: {
        sent,
        responded: responsesCount,
        responsesCount,
        dealCount,
        responseRate: responseRate?.toFixed(2) ?? null,
        costPerResponse: costPerResponse?.toFixed(2) ?? null,
        costPerAcquisition: costPerAcquisition?.toFixed(2) ?? null,
        spent,
      },
      funnel: [
        { stage: 'Sent', count: sent },
        { stage: 'Responded', count: responsesCount },
        { stage: 'Deal', count: dealCount },
      ],
      notTracked: campaignEngagementNotTrackedSentence(),
      responses,
      deliveryBreakdown,
    });
  });

  // ============================================
  // CAMPAIGN RESPONSES (Inbound Response Tracking)
  // ============================================

  // Get all responses for the organization
  api.get("/api/responses", isAuthenticated, getOrCreateOrg, async (req, res) => {
    const org = req.organization;
    const responses = await storage.getCampaignResponses(org.id);
    res.json(responses);
  });

  // Log a new response (auto-attributes to campaign if tracking code matches)
  api.post("/api/responses", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const responseBodySchema = z.object({
        trackingCode: z.string().optional(),
        channel: z.string().min(1, "channel is required"),
        content: z.string().optional(),
        leadId: z.number().int().positive().optional(),
        contactName: z.string().optional(),
        contactEmail: z.string().email().optional().or(z.literal("")),
        contactPhone: z.string().optional(),
        metadata: z.record(z.string(), z.unknown()).optional(),
      });
      const bodyParsed = responseBodySchema.safeParse(req.body);
      if (!bodyParsed.success) {
        return Errors.validationFailed(res, bodyParsed.error.issues);
      }
      const { trackingCode, channel, content, leadId, contactName, contactEmail, contactPhone, metadata } = bodyParsed.data;
      
      let campaignId: number | undefined;
      let isAttributed = false;
      
      if (trackingCode) {
        const campaign = await storage.getCampaignByTrackingCode(trackingCode);
        if (campaign && campaign.organizationId === org.id) {
          campaignId = campaign.id;
          isAttributed = true;
          
          await storage.updateCampaign(campaign.id, {
            totalResponded: (campaign.totalResponded || 0) + 1
          }, org.id);
        }
      }
      
      const input = insertCampaignResponseSchema.parse({
        organizationId: org.id,
        leadId: leadId || null,
        campaignId: campaignId || null,
        channel,
        content,
        trackingCode: trackingCode || null,
        isAttributed,
        contactName,
        contactEmail,
        contactPhone,
        metadata,
        responseDate: clock.now(),
      });
      
      const response = await storage.createCampaignResponse(input);
      
      if (leadId && campaignId) {
        await storage.updateLead(leadId, {
          sourceCampaignId: campaignId,
          sourceTrackingCode: trackingCode,
        }, org.id);
      }
      
      res.status(201).json(response);
    } catch (err) {
      if (err instanceof z.ZodError) {
        return Errors.badRequest(res, err.issues[0].message);
      }
      throw err;
    }
  });

  // Get a specific response
  api.get("/api/responses/:id", isAuthenticated, getOrCreateOrg, async (req, res) => {
    const org = req.organization;
    const response = await storage.getCampaignResponse(org.id, Number(routeParam(req.params.id)));
    // 2026-06-10 (T0-2 sweep): cross-tenant read IDOR — 404, never confirm
    // another org's response exists.
    if (!response || response.organizationId !== org.id) return Errors.notFound(res, "Response");
    res.json(response);
  });

  // Update a response
  api.put("/api/responses/:id", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const validated = insertCampaignResponseSchema.partial().parse(req.body);
      // 2026-06-10 (T0-2 sweep): scope the write to this org so a foreign id
      // is a no-op that 404s.
      const response = await storage.updateCampaignResponse(Number(routeParam(req.params.id)), validated, org.id);
      if (!response) return Errors.notFound(res, "Response");
      res.json(response);
    } catch (err) {
      if (err instanceof z.ZodError) return Errors.badRequest(res, err.issues[0].message);
      throw err;
    }
  });

  // Delete a response
  api.delete("/api/responses/:id", isAuthenticated, getOrCreateOrg, async (req, res) => {
    const org = req.organization;
    // 2026-06-10 (T0-2 sweep): org-scoped delete — a foreign id deletes nothing.
    await storage.deleteCampaignResponse(Number(routeParam(req.params.id)), org.id);
    res.status(204).send();
  });

  // ============================================
  // TARGET COUNTIES (Acquisition Workflow)
  // ============================================

  // Get all target counties for the organization
  api.get("/api/target-counties", isAuthenticated, getOrCreateOrg, async (req, res) => {
    const org = req.organization;
    const counties = await storage.getTargetCounties(org.id);
    res.json(counties);
  });

  // Get a specific target county
  api.get("/api/target-counties/:id", isAuthenticated, getOrCreateOrg, async (req, res) => {
    const org = req.organization;
    const county = await storage.getTargetCounty(org.id, Number(routeParam(req.params.id)));
    if (!county) return Errors.notFound(res, "Target county");
    res.json(county);
  });

  // Create a new target county
  api.post("/api/target-counties", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const { insertTargetCountySchema } = await import("@shared/schema");
      const input = insertTargetCountySchema.parse({
        ...req.body,
        organizationId: org.id,
      });
      const county = await storage.createTargetCounty(input);
      res.status(201).json(county);
    } catch (err) {
      if (err instanceof z.ZodError) {
        return Errors.badRequest(res, err.issues[0].message);
      }
      throw err;
    }
  });

  // Update a target county
  api.put("/api/target-counties/:id", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const county = await storage.getTargetCounty(org.id, Number(routeParam(req.params.id)));
      if (!county) return Errors.notFound(res, "Target county");
      const validated = updateTargetCountySchema.parse(req.body);
      const updated = await storage.updateTargetCounty(county.id, validated, org.id);
      res.json(updated);
    } catch (err) {
      if (err instanceof z.ZodError) return Errors.badRequest(res, err.issues[0].message);
      throw err;
    }
  });

  // Delete a target county
  api.delete("/api/target-counties/:id", isAuthenticated, getOrCreateOrg, async (req, res) => {
    const org = req.organization;
    const county = await storage.getTargetCounty(org.id, Number(routeParam(req.params.id)));
    if (!county) return Errors.notFound(res, "Target county");
    
    await storage.deleteTargetCounty(county.id, org.id);
    res.status(204).send();
  });

  // ============================================
  // CAMPAIGN SEQUENCES (Drip Campaign Automation)
  // ============================================

  // Get all sequences for the organization
  api.get("/api/sequences", isAuthenticated, getOrCreateOrg, async (req, res) => {
    const org = req.organization;
    const sequences = await storage.getSequences(org.id);
    res.json(sequences);
  });

  // Get sequence stats (enrollment counts)
  api.get("/api/sequences/stats", isAuthenticated, getOrCreateOrg, async (req, res) => {
    const org = req.organization;
    const stats = await storage.getSequenceStats(org.id);
    res.json(stats);
  });

  // Get a specific sequence with its steps
  api.get("/api/sequences/:id", isAuthenticated, getOrCreateOrg, async (req, res) => {
    const org = req.organization;
    const sequence = await storage.getSequence(org.id, Number(routeParam(req.params.id)));
    if (!sequence) return Errors.notFound(res, "Sequence");

    const steps = await storage.getSequenceSteps(org.id, sequence.id);
    res.json({ ...sequence, steps });
  });

  // A sequence SENDS — its steps go out as email, SMS and physical mail on
  // the org's accounts and credits (sequenceProcessor). Building one,
  // editing what it says, enrolling a lead and resuming an enrollment are
  // the same act as sending a campaign, so they take the same gate
  // (canCreateCampaign: owner, admin). Pausing and cancelling an enrollment
  // stay open to every role: stopping a send is always allowed.
  // Create a new sequence. With `steps`, the sequence and every step are saved
  // together or not at all.
  api.post("/api/sequences", isAuthenticated, getOrCreateOrg, requirePermission("canCreateCampaign"), idempotencyMiddleware, async (req, res) => {
    try {
      const org = req.organization;
      const input = insertCampaignSequenceSchema.parse({
        ...req.body,
        organizationId: org.id,
      });
      const sequence = req.body.steps === undefined
        ? await storage.createSequence(input)
        : await createSequenceWithSteps(input, sequenceStepDraftsSchema.parse(req.body.steps));
      res.status(201).json(sequence);
    } catch (err) {
      if (err instanceof z.ZodError) {
        return Errors.badRequest(res, err.issues[0].message);
      }
      throw err;
    }
  });

  // Update a sequence
  api.put("/api/sequences/:id", isAuthenticated, getOrCreateOrg, requirePermission("canCreateCampaign"), async (req, res) => {
    try {
      const org = req.organization;
      const sequence = await storage.getSequence(org.id, Number(routeParam(req.params.id)));
      if (!sequence) return Errors.notFound(res, "Sequence");
      const validated = updateCampaignSequenceSchema.parse(req.body);
      const updated = req.body.steps === undefined
        ? await storage.updateSequence(org.id, sequence.id, validated)
        : await saveSequenceWithSteps(org.id, sequence.id, validated, sequenceStepDraftsSchema.parse(req.body.steps));
      if (!updated) return Errors.notFound(res, "Sequence");
      res.json(updated);
    } catch (err) {
      if (err instanceof z.ZodError) return Errors.badRequest(res, err.issues[0].message);
      throw err;
    }
  });

  // Delete a sequence
  api.delete("/api/sequences/:id", isAuthenticated, getOrCreateOrg, requirePermission("canDeleteCampaign"), async (req, res) => {
    const org = req.organization;
    const sequence = await storage.getSequence(org.id, Number(routeParam(req.params.id)));
    if (!sequence) return Errors.notFound(res, "Sequence");
    
    await storage.deleteSequence(org.id, sequence.id);
    res.status(204).send();
  });

  // ============================================
  // SEQUENCE STEPS
  // ============================================

  // Get steps for a sequence
  api.get("/api/sequences/:id/steps", isAuthenticated, getOrCreateOrg, async (req, res) => {
    const org = req.organization;
    const sequence = await storage.getSequence(org.id, Number(routeParam(req.params.id)));
    if (!sequence) return Errors.notFound(res, "Sequence");

    const steps = await storage.getSequenceSteps(org.id, sequence.id);
    res.json(steps);
  });

  // Add a step to a sequence
  api.post("/api/sequences/:id/steps", isAuthenticated, getOrCreateOrg, requirePermission("canCreateCampaign"), async (req, res) => {
    try {
      const org = req.organization;
      const sequence = await storage.getSequence(org.id, Number(routeParam(req.params.id)));
      if (!sequence) return Errors.notFound(res, "Sequence");
      
      const existingSteps = await storage.getSequenceSteps(org.id, sequence.id);
      const nextStepNumber = existingSteps.length + 1;
      
      const input = insertSequenceStepSchema.parse({
        ...req.body,
        sequenceId: sequence.id,
        stepNumber: nextStepNumber,
      });
      const step = await storage.createSequenceStep(input);
      res.status(201).json(step);
    } catch (err) {
      if (err instanceof z.ZodError) {
        return Errors.badRequest(res, err.issues[0].message);
      }
      throw err;
    }
  });

  // reorder — registered BEFORE /api/sequences/:id/steps/:stepId so the literal path wins (2026-07-11 route-order sweep).
  api.put("/api/sequences/:id/steps/reorder", isAuthenticated, getOrCreateOrg, requirePermission("canCreateCampaign"), async (req, res) => {
    const org = req.organization;
    const sequence = await storage.getSequence(org.id, Number(routeParam(req.params.id)));
    if (!sequence) return Errors.notFound(res, "Sequence");

    const parsed = reorderStepsSchema.safeParse(req.body);
    if (!parsed.success) {
      return Errors.validationFailed(res, parsed.error.issues);
    }
    const { stepIds } = parsed.data;
    await storage.reorderSequenceSteps(org.id, sequence.id, stepIds);
    
    const steps = await storage.getSequenceSteps(org.id, sequence.id);
    res.json(steps);
  });

  // Update a step
  api.put("/api/sequences/:id/steps/:stepId", isAuthenticated, getOrCreateOrg, requirePermission("canCreateCampaign"), async (req, res) => {
    try {
      const org = req.organization;
      const sequence = await storage.getSequence(org.id, Number(routeParam(req.params.id)));
      if (!sequence) return Errors.notFound(res, "Sequence");
      const validated = updateSequenceStepSchema.parse(req.body);
      // 2026-06-10 (T0-2 sweep): constrain to the org-checked sequence —
      // previously a foreign stepId under your own sequence id wrote
      // cross-tenant.
      const step = await storage.updateSequenceStep(org.id, Number(routeParam(req.params.stepId)), validated, sequence.id);
      if (!step) return Errors.notFound(res, "Step");
      res.json(step);
    } catch (err) {
      if (err instanceof z.ZodError) return Errors.badRequest(res, err.issues[0].message);
      throw err;
    }
  });

  // Delete a step
  api.delete("/api/sequences/:id/steps/:stepId", isAuthenticated, getOrCreateOrg, requirePermission("canCreateCampaign"), async (req, res) => {
    const org = req.organization;
    const sequence = await storage.getSequence(org.id, Number(routeParam(req.params.id)));
    if (!sequence) return Errors.notFound(res, "Sequence");
    
    // 2026-06-10 (T0-2 sweep): constrain to the org-checked sequence.
    try {
      await storage.deleteSequenceStep(org.id, Number(routeParam(req.params.stepId)), sequence.id);
    } catch (err) {
      if (!(err instanceof StepRemovalRefused)) throw err;
      return Errors.conflict(
        res,
        "People are enrolled in this sequence, so its steps can only be changed together. Refresh the page, then make your change again.",
        { code: "SEQUENCE_HAS_ENROLLMENTS" },
      );
    }
    res.status(204).send();
  });

  // Reorder steps
  const reorderStepsSchema = z.object({
    stepIds: z.array(z.number().int().positive()).min(1, "stepIds must be a non-empty array"),
  });


  // ============================================
  // SEQUENCE ENROLLMENTS
  // ============================================

  // Get enrollments for a sequence
  api.get("/api/sequences/:id/enrollments", isAuthenticated, getOrCreateOrg, async (req, res) => {
    const org = req.organization;
    const sequence = await storage.getSequence(org.id, Number(routeParam(req.params.id)));
    if (!sequence) return Errors.notFound(res, "Sequence");

    const enrollments = await storage.getSequenceEnrollments(org.id, sequence.id);
    res.json(enrollments);
  });

  // Get every enrollment still in play: active, and paused (resumable)
  api.get("/api/enrollments/active", isAuthenticated, getOrCreateOrg, async (req, res) => {
    const org = req.organization;
    const enrollments = await storage.getActiveEnrollments(org.id);
    res.json(await rowsInLeadScope(org.id, await assignedLeadScopeForRequest(req), enrollments, (e) => e.leadId));
  });

  // Enroll a lead in a sequence
  const enrollLeadSchema = z.object({
    leadId: z.number().int().positive("leadId is required"),
  });

  api.post("/api/sequences/:id/enroll", isAuthenticated, getOrCreateOrg, requirePermission("canCreateCampaign"), async (req, res) => {
    try {
      const org = req.organization;
      const sequence = await storage.getSequence(org.id, Number(routeParam(req.params.id)));
      if (!sequence) return Errors.notFound(res, "Sequence");

      const parsed = enrollLeadSchema.safeParse(req.body);
      if (!parsed.success) {
        return Errors.validationFailed(res, parsed.error.issues);
      }
      const { leadId } = parsed.data;
      const lead = await storage.getLead(org.id, leadId);
      if (!lead) return Errors.notFound(res, "Lead");

      // Check if lead is already enrolled in this sequence
      const existingEnrollments = await storage.getLeadEnrollments(org.id, leadId);
      const alreadyEnrolled = existingEnrollments.find(
        e => e.sequenceId === sequence.id && (e.status === "active" || e.status === "paused")
      );
      if (alreadyEnrolled?.status === "paused") {
        // A second row would start the sequence over for someone it was
        // stopped for, usually because they replied.
        return Errors.badRequest(
          res,
          `Lead is already in this sequence and paused (${alreadyEnrolled.pauseReason || "no reason recorded"}). Resume it from the Enrollments tab.`,
        );
      }
      if (alreadyEnrolled) {
        return Errors.badRequest(res, "Lead is already enrolled in this sequence");
      }
      const started = await startEnrollment(sequence, leadId);
      if ("refused" in started) return Errors.badRequest(res, started.refused);
      res.status(201).json(started.enrollment);
    } catch (err) {
      if (err instanceof z.ZodError) {
        return Errors.badRequest(res, err.issues[0].message);
      }
      throw err;
    }
  });

  // Pause an enrollment
  const pauseEnrollmentSchema = z.object({
    reason: z.string().optional(),
  });

  // Enrollments carry no org column, so ownership is proven through the parent
  // sequence — getSequenceEnrollment itself constrains that parent to the
  // organization, and the sequence read below repeats it. 404 hides existence.
  const getOwnedEnrollment = async (orgId: number, enrollmentId: number) => {
    const enrollment = await storage.getSequenceEnrollment(orgId, enrollmentId);
    if (!enrollment) return undefined;
    const sequence = await storage.getSequence(orgId, enrollment.sequenceId);
    return sequence ? enrollment : undefined;
  };

  api.post("/api/enrollments/:id/pause", isAuthenticated, getOrCreateOrg, async (req, res) => {
    const org = req.organization;
    const parsed = pauseEnrollmentSchema.safeParse(req.body);
    if (!parsed.success) {
      return Errors.validationFailed(res, parsed.error.issues);
    }
    const { reason } = parsed.data;
    const owned = await getOwnedEnrollment(org.id, Number(routeParam(req.params.id)));
    if (!owned) return Errors.notFound(res, "Enrollment");
    const enrollment = await storage.pauseEnrollment(org.id, owned.id, reason || "Manually paused");
    res.json(enrollment);
  });

  // Resume an enrollment
  api.post("/api/enrollments/:id/resume", isAuthenticated, getOrCreateOrg, requirePermission("canCreateCampaign"), async (req, res) => {
    const org = req.organization;
    const owned = await getOwnedEnrollment(org.id, Number(routeParam(req.params.id)));
    if (!owned) return Errors.notFound(res, "Enrollment");
    const enrollment = await storage.resumeEnrollment(org.id, owned.id);
    res.json(enrollment);
  });

  // Cancel an enrollment
  api.post("/api/enrollments/:id/cancel", isAuthenticated, getOrCreateOrg, async (req, res) => {
    const org = req.organization;
    const owned = await getOwnedEnrollment(org.id, Number(routeParam(req.params.id)));
    if (!owned) return Errors.notFound(res, "Enrollment");
    const enrollment = await storage.cancelEnrollment(org.id, owned.id);
    res.json(enrollment);
  });

  // Get lead's enrollments
  api.get("/api/leads/:id/enrollments", isAuthenticated, getOrCreateOrg, async (req, res) => {
    const org = req.organization;
    const lead = await storage.getLead(org.id, Number(routeParam(req.params.id)));
    if (!lead) return Errors.notFound(res, "Lead");

    const enrollments = await storage.getLeadEnrollments(org.id, lead.id);
    res.json(enrollments);
  });
  
  api.put("/api/campaigns/:id", isAuthenticated, getOrCreateOrg, requirePermission("canCreateCampaign"), async (req, res) => {
    try {
      const validated = updateCampaignSchema.parse(req.body);
      if (validated.language != null && !isOutreachLanguage(validated.language)) {
        return Errors.badRequest(res, `language must be one of ${OUTREACH_LANGUAGES.join(", ")}`);
      }
      const editsCopy = CAMPAIGN_COPY_FIELDS.some((f) => validated[f] !== undefined);
      if (editsCopy) {
        const existing = await storage.getCampaign(getOrganizationId(req as AuthenticatedRequest), Number(routeParam(req.params.id)));
        if (!existing) return Errors.notFound(res, "Campaign");
        if ((existing.totalSent ?? 0) > 0) {
          return Errors.badRequest(
            res,
            "This campaign has already been sent, so its message can no longer be changed. Create a new campaign to send something different.",
          );
        }
      }
      // Tenant-scoped: updateCampaign's organizationId parameter is optional,
      // and omitting it here let a caller edit any organization's campaign by
      // guessing its id (2026-09-04).
      const campaign = await storage.updateCampaign(
        Number(routeParam(req.params.id)),
        validated,
        getOrganizationId(req as AuthenticatedRequest),
      );
      if (!campaign) return Errors.notFound(res, "Campaign");
      res.json(campaign);
    } catch (err) {
      if (err instanceof z.ZodError) return Errors.badRequest(res, err.issues[0].message);
      throw err;
    }
  });
  
  // Send direct mail campaign with credit pre-checks
  api.post("/api/campaigns/:id/send-direct-mail", isAuthenticated, getOrCreateOrg, requirePermission("canCreateCampaign"), idempotencyMiddleware, async (req, res) => {
    try {
      const org = req.organization;
      const campaignId = parseInt(routeParam(req.params.id));
      const sendMailSchema = z.object({
        pieceType: mailPieceType,
        leadIds: z.array(z.number().int().positive()).min(1, "leadIds must be a non-empty array"),
      });
      const parsed = sendMailSchema.safeParse(req.body);
      if (!parsed.success) {
        return Errors.validationFailed(res, parsed.error.issues);
      }
      const { pieceType } = parsed.data;
      // De-duplicated before anything is counted: a repeated id was charged
      // and printed twice.
      const leadIds = Array.from(new Set(parsed.data.leadIds));

      const { directMailService, DIRECT_MAIL_COSTS, MailAlreadySentError } = await import("./services/directMail");
      const { ProviderNotContactedError } = await import("./services/actions/outwardAction");
      
      // The physical-mail lane (founder decision 2026-10-17, mail/mailLane.ts):
      // the org's own Lob key (no credits), or RangeMeridian house mail (credits,
      // under the org's VERIFIED return address). A refused lane stops here,
      // before anything is claimed or charged.
      // A house piece is priced at this surface's listed price (sendPricing),
      // raised to the self-funding floor if it ever falls below it, and
      // pre-paid from PURCHASED credits only (decision B).
      const {
        resolveMailLane,
        chargeHouseMail,
        isHouseMailShort,
        refundUnbilledHouseMail,
        providerDidNotBill,
        purchasedCreditsAvailable,
        postcardSpec,
        letterSpec,
      } = await import("./services/mail/mailLane");

      const campaign = await storage.getCampaign(org.id, campaignId);
      if (!campaign || campaign.type !== 'direct_mail') {
        return Errors.badRequest(res, "Invalid campaign or not a direct mail campaign");
      }

      // Refuse rather than print a placeholder. A campaign with no content was
      // mailed as "Special Offer!" (postcard front) or "Letter content"
      // (letter), and a postcard with no subject carried "We are interested in
      // your property." on its back — text the customer never wrote, on
      // physical mail, paid for and undeletable once printed. Nothing is
      // claimed or charged before this check.
      const mailContent = (campaign.content ?? "").trim();
      const mailMessage = (campaign.subject ?? "").trim();
      const copyRefusal = mailCopyRefusal(campaign, pieceType);
      if (copyRefusal) return Errors.badRequest(res, copyRefusal.message, copyRefusal.details);

      // Who it goes to: a lead without a full address, without a fact the copy
      // uses, or that the pre-mail scanner holds back (your own parcels, mailed
      // in the last 90 days, returned mail, asked not to be mailed) is left
      // out by name, before any postage is paid.
      const isPostcard = pieceType.startsWith('postcard_');
      const { recipients: validLeads, leftOut, dedupe } = await chooseMailRecipients(
        org.id,
        leadIds,
        isPostcard ? `${mailContent}\n${mailMessage}` : mailContent,
      );

      // The lane is resolved once the content is known (a letter's page count
      // is confirmed from it), and still before anything is claimed or charged.
      const mailLane = await resolveMailLane(
        org.id,
        // A letter's page count is confirmed from its content; the house lane
        // refuses one it cannot confirm (decision 2026-10-18).
        isPostcard ? postcardSpec(pieceType.replace('postcard_', '')) : letterSpec({ file: pricedLetter(mailContent, validLeads) }),
        { via: 'lob', listedCredits: DIRECT_MAIL_COSTS[pieceType] },
      );
      if (mailLane.lane === 'refused') {
        return Errors.badRequest(res, mailLane.message, { reason: mailLane.reason, lane: 'refused' });
      }
      const usingOrgLobCredentials = mailLane.lane === 'own_account';

      // Get the organization's default mail sender identity
      const mailSenderIdentity = await storage.getDefaultMailSenderIdentity(org.id);
      if (!mailSenderIdentity) {
        return Errors.badRequest(res, "No return address configured. Please set up a mail sender identity in Mail Settings.");
      }

      // Own-key sends keep the old warning for an unverified address; a house
      // send cannot reach this line without a verified one (the lane above).
      let identityWarning: string | undefined;
      if (mailSenderIdentity.status !== 'verified') {
        identityWarning = `Warning: Return address "${mailSenderIdentity.name}" is not verified. Mail may be delayed or returned.`;
      }

      // A house order is charged only when it will PRINT: a live-mode send
      // that is not simulated (the house lane itself requires the armed
      // interlock and a live RangeMeridian key). A test-mode or simulated send
      // prints nothing and costs nothing.
      const houseCharges = mailLane.lane === 'house' && mailReallyPrints(org);
      const costPerPiece = houseCharges && mailLane.lane === 'house' ? mailLane.creditsPerPiece : 0;
      const totalCost = costPerPiece * validLeads.length;

      if (validLeads.length === 0) {
        return sendErrorWithFields(res, 409, "ALL_RECIPIENTS_FILTERED", `Nothing was mailed and nothing was charged. ${leftOutSentence(leftOut)}.`, {
          leftOut,
          dedupe: dedupeCounts(dedupe),
        });
      }

      // Only check credits for a charged house order — and only PURCHASED
      // credits count (grants never pay for house mail).
      if (houseCharges) {
        const purchased = await purchasedCreditsAvailable(org.id);
        if (purchased < totalCost) {
          return Errors.paymentRequired(res, "RangeMeridian mail is paid from purchased credits, and your purchased balance is short.", {
            requiredCredits: totalCost,
            purchasedCredits: purchased,
            creditsPerPiece: costPerPiece,
            recipientCount: validLeads.length,
            purchaseUrl: "/usage",
            byokSettingsUrl: "/settings/byok",
          });
        }
      } else {
        logger.info(`Skipping credit pre-check for org - using org Lob credentials`, { orgId: org.id });
      }

      // Create return address snapshot from mail sender identity
      const returnAddressSnapshot = {
        companyName: mailSenderIdentity.companyName,
        addressLine1: mailSenderIdentity.addressLine1,
        addressLine2: mailSenderIdentity.addressLine2 || undefined,
        city: mailSenderIdentity.city,
        state: mailSenderIdentity.state,
        zipCode: mailSenderIdentity.zipCode,
        country: mailSenderIdentity.country,
      };

      // Determine mail type from pieceType
      const mailType = pieceType.startsWith('postcard_') ? 'postcard' : 'letter';

      // Create mailing order record with pending status
      // creditsUsed is 0 when using org Lob credentials (BYOK)
      //
      // The order is also the send's CLAIM (audit of 224a5c0): it carries the
      // client's Idempotency-Key under a unique (org, key) index and is opened
      // BEFORE any credit moves. The response cache (idempotencyMiddleware)
      // only answers a retry after the first send has finished — a retry that
      // arrives while the first is still printing (the client gives up at
      // 30s; a large send takes longer) used to open a second order with new
      // piece keys, debit again, and print every remaining piece twice. Now
      // that retry collides here and is answered with the order in flight.
      const rawOpKey = req.headers?.["idempotency-key"];
      const operationKey =
        typeof rawOpKey === "string" && rawOpKey.trim() ? rawOpKey.trim().slice(0, 200) : null;
      let mailingOrder: Awaited<ReturnType<typeof storage.createMailingOrder>>;
      try {
        mailingOrder = await storage.createMailingOrder({
          organizationId: org.id,
          campaignId,
          mailSenderIdentityId: mailSenderIdentity.id,
          returnAddressSnapshot,
          mailType,
          totalPieces: validLeads.length,
          costPerPiece,
          totalCost: costPerPiece * validLeads.length,
          creditsUsed: costPerPiece * validLeads.length,
          status: 'pending',
          operationKey,
        });
      } catch (claimErr) {
        const code = (claimErr as { code?: string; cause?: { code?: string } })?.code
          ?? (claimErr as { cause?: { code?: string } })?.cause?.code;
        if (!operationKey || code !== "23505") throw claimErr;
        const [existing] = await db
          .select({
            id: mailingOrders.id,
            status: mailingOrders.status,
            totalPieces: mailingOrders.totalPieces,
            sentPieces: mailingOrders.sentPieces,
            failedPieces: mailingOrders.failedPieces,
          })
          .from(mailingOrders)
          .where(and(eq(mailingOrders.organizationId, org.id), eq(mailingOrders.operationKey, operationKey)))
          .limit(1);
        return sendError(
          res,
          409,
          "SEND_ALREADY_STARTED",
          "This send was already started, so nothing new was mailed or charged. Mailings on the campaign shows how far it has got.",
          { mailingOrder: existing ?? null },
        );
      }

      // Only deduct credits if NOT using org Lob credentials (BYOK). After the
      // claim, so a duplicate never reaches the debit.
      // A send that fails before any piece is sent RELEASES its claim (the
      // order is marked failed and its key cleared), so a retry of the same
      // send is a new attempt — not a 409 saying it "already started" when it
      // never did (audit of 7cc7345). A debit already taken is returned.
      const debitCents = costPerPiece * validLeads.length;
      let debited = false;
      let houseCharge: Awaited<ReturnType<typeof chargeHouseMail>> | null = null;
      let pieceOf = new Map<number, number>();
      const releaseClaim = async (errorMessage: string) => {
        await storage
          .updateMailingOrder(mailingOrder.id, { status: 'failed', errorMessage, operationKey: null }, org.id)
          .catch((e) => logger.error('[Campaigns] could not release a failed send claim', e instanceof Error ? e : undefined));
      };
      try {
        if (houseCharges && mailLane.lane === 'house') {
          // The order is the claim, so its id keys the charge: a retry of
          // this order cannot be charged twice.
          try {
            houseCharge = await chargeHouseMail({
              organizationId: org.id,
              lane: mailLane,
              units: validLeads.length,
              externalEventId: mailOrderChargeKey(mailingOrder.id),
              notes: `Direct mail campaign: ${campaign.name} - ${validLeads.length} pieces`,
            });
          } catch (chargeErr) {
            if (!isHouseMailShort(chargeErr)) throw chargeErr;
            await releaseClaim('Not enough purchased credits — nothing was mailed');
            return Errors.paymentRequired(res, chargeErr.message, { purchaseUrl: "/usage", byokSettingsUrl: "/settings/byok" });
          }
          debited = houseCharge.debitedCents > 0;
        } else {
          logger.info(`Skipping credit deduction for org - using org Lob credentials`, { orgId: org.id });
        }

        // The order reads 'sending', and every piece has a row before the first
        // is handed over, so a restart cannot lose count of them.
        pieceOf = await startMailPieces(org.id, mailingOrder.id, validLeads.map((lead) => ({
          leadId: lead.id,
          recipientName: recipientNameOf(lead),
          recipientAddressLine1: lead.address,
          recipientCity: lead.city,
          recipientState: lead.state,
          recipientZipCode: lead.zip,
          // Unique 8-char code for attribution
          trackingCode: crypto.randomBytes(4).toString("hex").toUpperCase(),
        })));
      } catch (preSendErr) {
        if (debited) {
          // No piece reached Lob — certainly not billed.
          await refundUnbilledHouseMail(
            org.id,
            houseCharge,
            { providerNotBilled: true },
            `Direct mail send failed before any piece was sent (${campaign.name})`,
          );
        }
        await releaseClaim('The send failed before any piece was sent — nothing was mailed');
        throw preSendErr;
      }

      // Build sender address for Lob
      const senderAddress = {
        name: mailSenderIdentity.companyName,
        addressLine1: mailSenderIdentity.addressLine1,
        addressLine2: mailSenderIdentity.addressLine2 || undefined,
        city: mailSenderIdentity.city,
        state: mailSenderIdentity.state,
        zip: mailSenderIdentity.zipCode,
      };

      // Get current mail mode from organization settings
      const mailMode = (org.settings?.mailMode || 'test') as 'test' | 'live';
      const isTestMode = mailMode === 'test';

      // Actually send the mail pieces via Lob
      const sendResults: Array<{ leadId: number; success: boolean; lobId?: string; expectedDeliveryDate?: Date; error?: string; isTest?: boolean; unconfirmed?: boolean }> = [];
      let refundedCents = 0;
      const notMailed: LeftOut[] = [];

      const sendEveryPiece = async () => {
        for (const lead of validLeads) {
          const recipientName = recipientNameOf(lead);
          const pieceId = pieceOf.get(lead.id);
          // Marks the piece and shows this sender is alive. Refused when the order
          // was ended as abandoned in the meantime: then nothing more goes out.
          if (pieceId === undefined || !(await takeMailPiece(org.id, mailingOrder.id, pieceId))) {
            throw new Error(`mailing order ${mailingOrder.id} is no longer this sender's`);
          }

          // Idempotency key for THIS piece (canonical law 8, BI74). Derived from
          // durable domain identity that already exists BEFORE the send:
          // `mailingOrder` was created above the loop and `lead.id` is a stable
          // row. Scoping to the ORDER — not just the lead — is what makes this
          // safe: retrying this send batch is suppressed, while a later,
          // deliberate mailing to the same lead creates a NEW mailing order and
          // therefore a new key. A lead-only key would have silently blocked the
          // second touch.
          const pieceIdempotencyKey = mailPieceKey(mailingOrder.id, lead.id);

          // Set once the provider has ACCEPTED the piece. A bookkeeping write
          // that fails after that point must not turn a mailed letter into a
          // "failed" one: it was counted sent AND failed, and the failed count
          // refunded a letter already in the post (quality directive 2026-09-29).
          let providerAccepted = false;
          try {
            let result: any;
            if (pieceType.startsWith('postcard_')) {
              const size = pieceType.replace('postcard_', '') as '4x6' | '6x9' | '6x11';
              result = await directMailService.sendPostcard({
                size,
                front: mailCopyHtml(mailContent, lead, "postcard"),
                back: postcardBackHtml(mailMessage, lead),
                to: {
                  name: recipientName,
                  addressLine1: lead.address!,
                  city: lead.city!,
                  state: lead.state!,
                  zip: lead.zip!,
                },
                from: senderAddress,
                idempotencyKey: pieceIdempotencyKey,
                // This route debited the mailing order above.
                housePrepaid: true,
              }, mailMode, org.id);
            } else {
              const letterHtml = mailCopyHtml(mailContent, lead, "letter");
              // This lead's own facts can push the letter onto a page nobody
              // paid for. It is not sent, and its charge goes back.
              if (houseCharges && mailCopyIsPersonal(mailContent)) {
                const own = await resolveMailLane(org.id, letterSpec({ file: letterHtml }), { via: 'lob', listedCredits: DIRECT_MAIL_COSTS[pieceType] });
                if (own.lane !== 'house' || own.creditsPerPiece > costPerPiece) {
                  throw new ProviderNotContactedError(
                    own.lane === 'refused' ? own.message : "This lead's letter runs longer than the others, so it costs more than the price shown",
                  );
                }
              }
              result = await directMailService.sendLetter({
                file: letterHtml,
                to: {
                  name: recipientName,
                  addressLine1: lead.address!,
                  city: lead.city!,
                  state: lead.state!,
                  zip: lead.zip!,
                },
                from: senderAddress,
                idempotencyKey: pieceIdempotencyKey,
                // This route debited the mailing order above.
                housePrepaid: true,
              }, mailMode, org.id);
            }

            const expectedDeliveryDate = result.expected_delivery_date ? new Date(result.expected_delivery_date) : undefined;
            // Trust the service's honest flag — the live-send interlock may
            // have degraded a 'live' request to Lob's test environment.
            sendResults.push({ leadId: lead.id, success: true, lobId: result.id, expectedDeliveryDate, isTest: result.isTestMode ?? isTestMode });
            providerAccepted = true;
            // A pre-paid piece that went to Lob's test environment (or was
            // simulated) printed nothing: its charge is returned.
            if (debited && (result.isTestMode === true || result.credentialSource === 'simulation')) {
              await refundUnbilledHouseMail(
                org.id,
                houseCharge,
                { providerNotBilled: true },
                `Direct mail piece to lead ${lead.id} printed nothing (test or simulated send)`,
                { amountCents: costPerPiece, refundKey: mailPieceRefundKey(houseCharge!.externalEventId, lead.id) },
              );
            }

            // Phase 3 Week 14 — Activation telemetry. First successfully-sent
            // direct-mail piece. Idempotent FIRST-occurrence — so a TEST send
            // recorded here fixed the org's first physical mail forever. Only
            // the OBSERVED mode counts: the service can downgrade a live
            // request to test (quality directive 2026-09-29).
            const sentLive = !(result.isTestMode ?? isTestMode);
            if (sentLive) {
              try {
                const { recordActivationEventAsync } = await import("./services/activation");
                recordActivationEventAsync({
                  orgId: org.id,
                  userId: null,
                  eventName: "first_letter_sent",
                  eventValue: { lobId: result.id, pieceType, isTestMode: false, source: "campaigns:send-direct-mail" },
                });
              } catch { /* non-fatal */ }
            }

            // A test or simulated piece printed nothing. Recorded as 'sent' it
            // held the lead out of real mail for the 90-day dedupe window.
            await settleMailPiece(org.id, mailingOrder, pieceId, {
              status: sentLive ? 'sent' : TEST_MAIL_PIECE_STATUS,
              lobMailId: result.id,
              lobUrl: result.url,
              expectedDeliveryDate,
            });
          } catch (err: any) {
            if (providerAccepted) {
              // The letter is mailed; only our record of it failed. Keep it
              // sent (no refund) and say what is missing. Closing the order looks
              // it up in the once-only record.
              logger.error(`[Campaigns] Piece ${pieceIdempotencyKey} was accepted by the provider but its record failed to save`, {
                metadata: { mailingOrderId: mailingOrder.id, leadId: lead.id, error: err instanceof Error ? err.message : String(err) },
              });
              continue;
            }
            // A replay is NOT a failure. The outward-action boundary throws
            // MailAlreadySentError when a piece for this key was already printed
            // — recording that as `failed` would understate the sent count and,
            // worse, invite an operator to re-send something already in the post.
            // The error carries the real Lob id, so the piece is recorded as sent.
            if (err instanceof MailAlreadySentError) {
              logger.warn(
                `[Campaigns] Piece ${pieceIdempotencyKey} was already sent (Lob id ${err.lobId ?? 'unknown'}) — not printing a second copy`,
              );
              sendResults.push({ leadId: lead.id, success: true, lobId: err.lobId ?? undefined, isTest: isTestMode });
              await settleMailPiece(org.id, mailingOrder, pieceId, { status: isTestMode ? TEST_MAIL_PIECE_STATUS : 'sent', lobMailId: err.lobId });
              continue;
            }

            // Record the failed piece, then return its upfront charge — ONLY
            // when Lob certainly did not bill it (a rejection, or never reached).
            // A timeout or 5xx may be a printed piece: its charge stands.
            const unconfirmed = !providerDidNotBill(err);
            const recorded = await settleMailPiece(org.id, mailingOrder, pieceId, {
              // A timeout or 5xx may be a printed piece, so it is not called
              // failed: the dedupe scanner still counts it as mailed.
              status: unconfirmed ? UNCONFIRMED_MAIL_PIECE_STATUS : 'failed',
              errorMessage: err.message,
            });
            // Not recorded: the order was ended meanwhile, and its charge went back then.
            if (debited && recorded) {
              const refunded = await refundUnbilledHouseMail(
                org.id,
                houseCharge,
                err,
                `Direct mail piece to lead ${lead.id} was not sent (${campaign.name})`,
                { amountCents: costPerPiece, refundKey: mailPieceRefundKey(houseCharge!.externalEventId, lead.id) },
              );
              if (refunded) refundedCents += costPerPiece;
            }
            const reason = notMailedReason(err, unconfirmed);
            sendResults.push({ leadId: lead.id, success: false, error: reason, unconfirmed });
            addLeftOut(notMailed, reason, lead);
          }
        }
      };

      /** Everything after the charge, to the answer the customer reads. */
      const sendAndReport = async () => {
        try {
          await sendEveryPiece();
        } catch (loopErr) {
          // The send cannot go on. Every piece that never left is refunded and
          // the campaign says how far it got; if that fails too, the sweep
          // (settleStoppedMailOrders) ends it later.
          await stopMailOrder(org.id, mailingOrder.id).catch((e: unknown) =>
            logger.error(`[Campaigns] mailing order ${mailingOrder.id} could not be ended`, e instanceof Error ? e : undefined),
          );
          throw loopErr;
        }

        const successCount = sendResults.filter(r => r.success).length;
        const failCount = sendResults.filter(r => !r.success).length;

        // Counts and the campaign's total were saved piece by piece. A piece whose
        // own record failed to save is still open, and ending the order settles it.
        const notSentNote = [leftOutSentence(notMailed), refundedCents > 0 ? `$${(refundedCents / 100).toFixed(2)} went back to your credits` : ""]
          .filter(Boolean)
          .map((part) => `${part}.`)
          .join(" ");
        const finished = await finishMailOrder(org.id, mailingOrder.id, notSentNote || null);
        if (!finished) await stopMailOrder(org.id, mailingOrder.id);

        // Record usage and handle refunds only if NOT using org credentials (BYOK)
        if (!finished) {
          // Ending the order recorded its usage.
        } else if (!usingOrgLobCredentials) {
          // Record usage only for successful sends
          if (successCount > 0) {
            await usageMeteringService.recordUsage(
              org.id,
              'direct_mail',
              successCount,
              { campaignId, pieceType, mailingOrderId: mailingOrder.id },
              false // already deducted upfront
            );
          }

          // Failed pieces were refunded one by one, each in the transaction
          // that recorded it (see the send loop) — nothing is owed here.
        } else {
          logger.info(`Skipping usage recording for org - using org Lob credentials (BYOK)`, { orgId: org.id });
        }

        // Honest test-mode aggregate: the org may have REQUESTED live mode,
        // but the live-send interlock can degrade the actual sends to Lob's
        // test environment. Report what happened, not what was asked for.
        const actuallyTestMode = successCount > 0
          ? sendResults.every((r) => !r.success || r.isTest === true)
          : isTestMode;

        const everyoneLeftOut = [...leftOut, ...notMailed];
        const piecesUnconfirmed = sendResults.filter((r) => r.unconfirmed).length;
        const outcome = successCount === 0
          ? piecesUnconfirmed > 0 ? "No piece was confirmed as mailed" : "Nothing was mailed"
          : actuallyTestMode
            ? `Test only, nothing was printed. ${successCount} would have been mailed`
            : `${successCount} mailed`;
        const notSent = leftOutSentence(everyoneLeftOut);
        return {
          success: successCount > 0,
          isTestMode: actuallyTestMode,
          mailingOrderId: mailingOrder.id,
          piecesQueued: successCount,
          piecesFailed: failCount,
          piecesUnconfirmed,
          totalCost: (costPerPiece * successCount) / 100,
          refunded: refundedCents / 100,
          leftOut: everyoneLeftOut,
          message: `${outcome}${notSent ? `. ${notSent}` : ""}${refundedCents > 0 ? `. $${(refundedCents / 100).toFixed(2)} was returned to your credits` : ""}.`,
          warning: identityWarning,
          details: sendResults,
          // Lens 36 / Tom Hsiao — surface what the pre-mail dedupe scanner did
          dedupe: dedupeCounts(dedupe),
        };
      };

      // A long mailing outlasts the browser's 30 seconds. Past this it is
      // answered as under way, and the campaign shows the rest as it goes out.
      const sending = sendAndReport();
      let timer: NodeJS.Timeout | undefined;
      const answer = await Promise.race([
        sending,
        new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), MAIL_ANSWER_AFTER_MS); }),
      ]).finally(() => clearTimeout(timer));
      if (answer) return res.json(answer);
      sending.catch((e: unknown) => logger.error(`[Campaigns] mailing order ${mailingOrder.id} stopped after it was answered`, e instanceof Error ? e : undefined));
      const soFar = sendResults.filter((r) => r.success).length;
      res.json({
        success: true,
        inProgress: true,
        isTestMode,
        mailingOrderId: mailingOrder.id,
        piecesQueued: soFar,
        piecesFailed: sendResults.length - soFar,
        piecesUnconfirmed: sendResults.filter((r) => r.unconfirmed).length,
        totalCost: totalCost / 100,
        refunded: refundedCents / 100,
        leftOut,
        message:
          `This mailing is going out now: ${soFar.toLocaleString("en-US")} of ${validLeads.length.toLocaleString("en-US")} done so far. ` +
          "You can close this. Mailings on the campaign shows how far it has got.",
        warning: identityWarning,
      });
    } catch (error: any) {
      logger.error("Direct mail send error", error instanceof Error ? error : undefined);
      Errors.internal(res, error instanceof Error ? error : new Error(error.message || "Failed to send direct mail"));
    }
  });

  // Lens 36 / Tom Hsiao — Pre-mail dedupe + credit-burn preview.
  // The UI calls this BEFORE showing the send modal so the investor sees
  // "you have X letters of credit, this campaign needs Y, you'll fall short
  // on letter Z" + which leads will be auto-skipped (owned parcels, recent
  // mail, returned mail, DNC) before any postage is paid.
  api.post("/api/campaigns/:id/pre-send-check", isAuthenticated, getOrCreateOrg, requirePermission("canCreateCampaign"), async (req, res) => {
    try {
      const org = req.organization;
      const campaignId = parseInt(routeParam(req.params.id));
      const parsed = z.object({
        leadIds: z.array(z.number().int().positive()).min(1, "leadIds array is required"),
        pieceType: mailPieceType.default("letter_1_page"),
      }).safeParse(req.body);
      if (!parsed.success) return Errors.badRequest(res, parsed.error.issues[0].message);
      const leadIds = Array.from(new Set(parsed.data.leadIds));

      const campaign = await storage.getCampaign(org.id, campaignId);
      if (!campaign) return Errors.notFound(res, "Campaign");

      const piece = parsed.data.pieceType;
      const { recipients, leftOut, dedupe } = await chooseMailRecipients(
        org.id,
        leadIds,
        piece === "letter_1_page" ? campaign.content ?? "" : `${campaign.content ?? ""}\n${campaign.subject ?? ""}`,
      );

      // The price and the balance the send itself would use: the mail lane's
      // price, and purchased credits only. Null where no credits are needed.
      const copyProblem = mailCopyRefusal(campaign, piece)?.message ?? null;
      const quote = await quoteMail(
        org,
        piece,
        recipients.length,
        piece === "letter_1_page" && !copyProblem ? pricedLetter(campaign.content ?? "", recipients) : undefined,
      );
      const balance = quote.purchasedCredits;
      const lettersOfRunway = balance === null ? null : Math.floor(balance / quote.perPieceCost);
      const shortLead = quote.hasEnoughCredits || lettersOfRunway === null ? null : recipients[lettersOfRunway] ?? null;

      res.json({
        ...quote,
        refusal: copyProblem ?? quote.refusal,
        campaignId,
        pieceType: piece,
        recipientCount: recipients.length,
        leftOut,
        costPerPiece: quote.perPieceCost / 100,
        dedupe: {
          ...dedupeCounts(dedupe),
          examples: {
            ownedParcel: dedupe.skipped.ownedParcel.slice(0, 3).map(l => ({
              id: l.id,
              name: `${l.firstName || ""} ${l.lastName || ""}`.trim(),
              address: l.address,
            })),
            recentlyMailed: dedupe.skipped.recentlyMailed.slice(0, 3).map(l => ({
              id: l.id,
              name: `${l.firstName || ""} ${l.lastName || ""}`.trim(),
            })),
            returnedMail: dedupe.skipped.returnedMail.slice(0, 3).map(l => ({
              id: l.id,
              name: `${l.firstName || ""} ${l.lastName || ""}`.trim(),
              address: l.address,
            })),
          },
        },
        creditBurn: {
          usingOrgLobCredentials: quote.lane === "own_account",
          balanceCents: balance,
          balanceDollars: balance === null ? null : balance / 100,
          requiredCents: quote.totalCost,
          requiredDollars: quote.totalCost / 100,
          lettersOfRunway,
          willFallShort: !quote.hasEnoughCredits,
          shortfallAtIndex: quote.hasEnoughCredits ? null : lettersOfRunway,
          shortfallLead: shortLead && {
            id: shortLead.id,
            name: `${shortLead.firstName || ""} ${shortLead.lastName || ""}`.trim() || "(unnamed)",
          },
        },
      });
    } catch (error: any) {
      logger.error("Pre-send check error", error instanceof Error ? error : undefined);
      Errors.internal(res, error instanceof Error ? error : new Error(error.message || "Pre-send check failed"));
    }
  });

  // Estimate cost for sending a campaign to selected recipients
  api.get("/api/campaigns/:id/estimate-cost", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const parsed = z.object({
        pieceType: mailPieceType,
        recipientCount: z.coerce.number().int().min(0).default(0),
      }).safeParse(req.query);
      if (!parsed.success) return Errors.badRequest(res, parsed.error.issues[0].message);
      const { pieceType, recipientCount } = parsed.data;
      const quote = await quoteMail(org, pieceType, recipientCount);

      res.json({
        pieceType,
        recipientCount,
        lane: quote.lane,
        refusal: quote.refusal,
        costPerPiece: quote.perPieceCost / 100,
        totalCost: quote.totalCost / 100,
        // Purchased credits, the only ones that pay for mail; null when none are needed.
        currentBalance: quote.purchasedCredits === null ? null : quote.purchasedCredits / 100,
        canAfford: quote.hasEnoughCredits,
        creditsNeeded: quote.creditsNeeded / 100,
        mailMode: org.settings?.mailMode || 'test',
        isTestMode: quote.isTestMode,
      });
    } catch (error: any) {
      Errors.internal(res, error instanceof Error ? error : new Error(error.message));
    }
  });

  // ============================================
  // CAMPAIGN OPTIMIZATIONS
  // ============================================
  
  
  api.get("/api/campaigns/:id/optimizations", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const campaignId = parseInt(routeParam(req.params.id));
      
      const campaign = await storage.getCampaign(org.id, campaignId);
      if (!campaign) {
        return Errors.notFound(res, "Campaign");
      }

      const optimizations = await storage.getCampaignOptimizations(campaignId);
      res.json(optimizations);
    } catch (error: any) {
      Errors.internal(res, error instanceof Error ? error : new Error(error.message || "Failed to get optimizations"));
    }
  });
  
  // 7-day response trend: daily response counts for sparkline charts
  api.get("/api/campaigns/:id/response-trend", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const campaignId = parseInt(routeParam(req.params.id));

      const campaign = await storage.getCampaign(org.id, campaignId);
      if (!campaign) {
        return Errors.notFound(res, "Campaign");
      }

      const perDay = new Map<string, number>();
      for (const reply of await listLoggedReplies(org.id, campaignId)) {
        const day = reply.at.slice(0, 10);
        perDay.set(day, (perDay.get(day) ?? 0) + 1);
      }

      // Fill in zero-count days so the client always gets exactly 7 data points
      const trend: { date: string; count: number }[] = [];
      for (let i = 6; i >= 0; i--) {
        const d = clock.now();
        d.setDate(d.getDate() - i);
        const dateStr = d.toISOString().slice(0, 10);
        trend.push({ date: dateStr, count: perDay.get(dateStr) ?? 0 });
      }

      res.json(trend);
    } catch (error: any) {
      Errors.internal(res, error instanceof Error ? error : new Error(error.message || "Failed to get response trend"));
    }
  });

  // W4.1 — the optimizer runs a gpt-4o call per invocation and used to be
  // the only AI surface with NO turn meter at all: it never counted against
  // ai_requests, never consulted the BYOK threshold, and billed platform
  // COGS invisibly. Same gate stack as chat now.
  api.post("/api/campaigns/:id/optimize", isAuthenticated, getOrCreateOrg, usageLimitGate("ai_requests"), aiByokThresholdGate(), async (req, res) => {
    let paxMessage: PaxMessage | null = null;
    try {
      const org = req.organization;
      const campaignId = parseInt(routeParam(req.params.id));

      const campaign = await storage.getCampaign(org.id, campaignId);
      if (!campaign) {
        return Errors.notFound(res, "Campaign");
      }

      const counted = await countPaxMessage(org.id, { isFounder: req.isFounder });
      if (!counted.ok) return refusePlanLimit(res, counted.usage);
      paxMessage = counted.message;

      const { campaignOptimizerService } = await import("./services/campaignOptimizer");
      // Past the allowance the wall's refusal propagates to the catch below
      // (a 429 naming the way forward), never a silent rules fallback.
      const result = await campaignOptimizerService.optimizeCampaign(campaign, { origin: "customer" });

      // Only AI suggestions use a message: the built-in rules stand in when
      // the AI failed, and a campaign meeting every benchmark never asks it.
      if (result.source === "ai") paxMessage.received(result.suggestions.map((s) => s.suggestion).join(" "));
      await paxMessage.settle(`no AI suggestions (${result.source})`);

      res.json({
        success: true,
        // "rules": no AI answer was available; these are the built-in
        // rule-based suggestions and are not presented as AI.
        source: result.source,
        campaignId,
        metrics: result.metrics,
        score: result.score,
        suggestionsGenerated: result.savedOptimizations,
        suggestions: result.suggestions,
      });
    } catch (error: any) {
      await paxMessage?.settle("campaign optimization failed");
      logger.error("Campaign optimization error", error instanceof Error ? error : undefined);
      Errors.internal(res, error instanceof Error ? error : new Error(error.message || "Failed to optimize campaign"));
    }
  });
  
  api.put("/api/optimizations/:id/implement", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const optimizationId = parseInt(routeParam(req.params.id));
      const { resultDelta } = req.body;
      // F-D39: refuse to mark another org's optimization as implemented.
      const { campaignOptimizations } = await import("@shared/schema");
      const { eq: dEq } = await import("drizzle-orm");
      const [existing] = await db
        .select()
        .from(campaignOptimizations)
        .where(dEq(campaignOptimizations.id, optimizationId));
      if (!existing || existing.organizationId !== org.id) {
        return Errors.notFound(res, "Optimization");
      }

      const updated = await storage.markOptimizationImplemented(org.id, optimizationId, resultDelta || null);
      if (!updated) {
        return Errors.notFound(res, "Optimization");
      }

      res.json(updated);
    } catch (error: any) {
      Errors.internal(res, error instanceof Error ? error : new Error(error.message || "Failed to mark optimization as implemented"));
    }
  });
  
  // ============================================
  // PRICING RATES
  // ============================================
  
  api.get("/api/pricing/rates", async (req, res) => {
    const { DIRECT_MAIL_COSTS } = await import("./services/directMail");
    
    res.json({
      actions: {
        email_sent: { name: "Email", costCents: CAMPAIGN_SEND_PRICE_CREDITS.email, description: "Per email sent" },
        sms_sent: { name: "SMS Text", costCents: CAMPAIGN_SEND_PRICE_CREDITS.sms, description: "Per text message" },
        ai_chat: { name: "AI Chat", costCents: 2, description: "Per AI conversation message" },
        ai_image: { name: "AI Image", costCents: 25, description: "Per image generated" },
        pdf_generated: { name: "Document PDF", costCents: 5, description: "Per document generated" },
        comps_query: { name: "Comps Analysis", costCents: 10, description: "Per property analysis" },
      },
      directMail: {
        postcard_4x6: { name: "Postcard 4x6", costCents: DIRECT_MAIL_COSTS.postcard_4x6, description: "Small postcard" },
        postcard_6x9: { name: "Postcard 6x9", costCents: DIRECT_MAIL_COSTS.postcard_6x9, description: "Standard postcard" },
        postcard_6x11: { name: "Postcard 6x11", costCents: DIRECT_MAIL_COSTS.postcard_6x11, description: "Large postcard" },
        letter_1_page: { name: "Letter (1 page)", costCents: DIRECT_MAIL_COSTS.letter_1_page, description: "Single page letter" },
        letter_2_page: { name: "Letter (2 pages)", costCents: DIRECT_MAIL_COSTS.letter_2_page, description: "Two page letter" },
      },
      monthlyAllowances: {
        free: { credits: 100, value: "$1.00" },
        starter: { credits: 1000, value: "$10.00" },
        pro: { credits: 5000, value: "$50.00" },
        scale: { credits: 25000, value: "$250.00" },
      },
    });
  });
  
  // ============================================
  // DIRECT MAIL SETTINGS & ESTIMATES
  // ============================================
  
  // Get direct mail status and configuration
  api.get("/api/direct-mail/status", isAuthenticated, getOrCreateOrg, async (req, res) => {
    const org = req.organization;
    const { directMailService, DIRECT_MAIL_COSTS } = await import("./services/directMail");
    
    const currentMode = org.settings?.mailMode || 'test';
    const availableModes = directMailService.getAvailableModes();
    
    res.json({
      isConfigured: directMailService.isAvailable(),
      currentMode,
      availableModes,
      hasTestMode: directMailService.hasTestMode(),
      hasLiveMode: directMailService.hasLiveMode(),
      pricing: DIRECT_MAIL_COSTS,
      deliveryDays: directMailService.getEstimatedDeliveryDays(),
    });
  });
  
  // Update mail mode (test/live)
  api.patch("/api/direct-mail/mode", isAuthenticated, getOrCreateOrg, async (req, res) => {
    const org = req.organization;
    // Test or live decides whether the whole org's mail prints and bills: the
    // same setting, and the same gate, as PATCH /api/organization settings.
    if (!req.permissionContext?.permissions.canAccessSettings) {
      return Errors.forbidden(res, "Changing the mail mode requires settings access.");
    }
    const modeSchema = z.object({ mode: z.enum(["test", "live"]) });
    const parsed = modeSchema.safeParse(req.body);
    if (!parsed.success) {
      return Errors.validationFailed(res, parsed.error.issues);
    }
    const { mode } = parsed.data;
    
    const { directMailService } = await import("./services/directMail");
    
    // Validate the mode is available
    if (mode === 'live' && !directMailService.hasLiveMode()) {
      return Errors.badRequest(res, "Live mode not available - no live API key configured");
    }
    if (mode === 'test' && !directMailService.hasTestMode()) {
      return Errors.badRequest(res, "Test mode not available - no test API key configured");
    }
    
    // Update organization settings. 2026-07 audit: atomic jsonb_set on the
    // single key — the old read-modify-write of the WHOLE settings object
    // silently dropped any concurrently-written sibling key (last-write-wins
    // clobber). Pattern from server/ai/supportAgent.ts.
    const { db } = await import("./db");
    const { organizations } = await import("@shared/schema");
    const { sql: sqlTag, eq: eqOp } = await import("drizzle-orm");
    await db
      .update(organizations)
      .set({
        settings: sqlTag`jsonb_set(COALESCE(${organizations.settings}, '{}'), '{mailMode}', ${JSON.stringify(mode)}::jsonb)` as any,
        updatedAt: clock.now(),
      })
      .where(eqOp(organizations.id, org.id));
    
    res.json({ 
      success: true, 
      mode,
      message: mode === 'test' 
        ? 'Test mode enabled - mail will not actually be sent' 
        : 'Live mode enabled - real mail will be sent and billed'
    });
  });
  
  // Get cost estimate for a batch of mail
  api.post("/api/direct-mail/estimate", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const estimateSchema = z.object({
        pieceType: mailPieceType,
        recipientCount: z.number().int().min(0).optional(),
        recipientIds: z.array(z.number().int().positive()).optional(),
      });
      const parsed = estimateSchema.safeParse(req.body);
      if (!parsed.success) {
        return Errors.validationFailed(res, parsed.error.issues);
      }
      const { pieceType, recipientCount } = parsed.data;
      const recipientIds = parsed.data.recipientIds && Array.from(new Set(parsed.data.recipientIds));

      // A quote counts the recipients the caller names: a count, or the ids.
      // There is no campaign-wide quote (DEFECT-0171): one counted every lead
      // in the org, read from the capped list, whatever the campaign targeted,
      // and no client asked for it.
      let count = recipientCount || 0;
      if (recipientIds) {
        count = recipientIds.length;
      }
      
      if (count <= 0) {
        return Errors.badRequest(res, "Must specify recipientCount or recipientIds");
      }
      
      const quote = await quoteMail(org, pieceType, count);
      res.json({
        ...quote,
        pieceType,
        recipientCount: count,
        currentMode: org.settings?.mailMode || 'test',
      });
    } catch (error: any) {
      Errors.internal(res, error instanceof Error ? error : new Error(error.message || "Failed to generate estimate"));
    }
  });

  // Verify a single address
  api.post("/api/direct-mail/verify-address", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const addressSchema = z.object({
        line1: z.string().min(1, "line1 is required"),
        line2: z.string().optional(),
        city: z.string().min(1, "city is required"),
        state: z.string().min(1, "state is required"),
        zip: z.string().min(1, "zip is required"),
      });
      const parsed = addressSchema.safeParse(req.body);
      if (!parsed.success) {
        return Errors.validationFailed(res, parsed.error.issues);
      }
      const { line1, line2, city, state, zip } = parsed.data;
      const org = req.organization;
      
      // A LEAD-address check (founder decision 2026-10-18): on the org's own
      // Lob key; on RangeMeridian's account only once a per-check cost is set, and
      // then pre-paid from purchased credits (mail/mailLane.ts).
      const { resolveAddressCheckLane, chargeHouseMail, isHouseMailShort, refundUnbilledHouseMail } = await import("./services/mail/mailLane");
      const lane = await resolveAddressCheckLane(org.id);
      if (lane.lane === "refused") {
        return Errors.badRequest(res, lane.message, { reason: "address_checks_own_key_only", byokSettingsUrl: "/settings/byok" });
      }
      let charge: Awaited<ReturnType<typeof chargeHouseMail>> | null = null;
      if (lane.lane === "house") {
        try {
          charge = await chargeHouseMail({ organizationId: org.id, lane, externalEventId: `addrcheck:${org.id}:${crypto.randomUUID()}` });
        } catch (chargeErr) {
          if (!isHouseMailShort(chargeErr)) throw chargeErr;
          return Errors.paymentRequired(res, chargeErr.message, { purchaseUrl: "/usage", byokSettingsUrl: "/settings/byok" });
        }
      }

      const { verifyAddress } = await import("./services/directMailService");

      const result = await verifyAddress({
        line1,
        line2,
        city,
        state,
        zip,
      }, org.id, { purpose: "lead_address", lane });
      if (charge && result.errorMessage) {
        await refundUnbilledHouseMail(org.id, charge, { providerNotBilled: result.providerNotBilled === true }, "Address check did not run");
      }
      res.json(result);
    } catch (error: any) {
      Errors.internal(res, error instanceof Error ? error : new Error(error.message || "Failed to verify address"));
    }
  });

  // Bulk verify addresses for leads
  api.post("/api/direct-mail/bulk-verify-addresses", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const bulkVerifySchema = z.object({
        leadIds: z.array(z.number().int().positive()).min(1, "leadIds array is required").max(100, "Maximum 100 addresses per batch"),
      });
      const parsed = bulkVerifySchema.safeParse(req.body);
      if (!parsed.success) {
        return Errors.validationFailed(res, parsed.error.issues);
      }
      const { leadIds } = parsed.data;

      if (leadIds.length > 100) {
        return Errors.badRequest(res, "Maximum 100 addresses can be verified at once");
      }
      
      // LEAD-address checks (founder decision 2026-10-18): on the org's own
      // Lob key; on RangeMeridian's account only once a per-check cost is set, and
      // then every check is pre-paid from purchased credits before Lob runs.
      const { resolveAddressCheckLane, chargeHouseMail, isHouseMailShort, refundUnbilledHouseMail } = await import("./services/mail/mailLane");
      const lane = await resolveAddressCheckLane(org.id);
      if (lane.lane === "refused") {
        return Errors.badRequest(res, lane.message, { reason: "address_checks_own_key_only", byokSettingsUrl: "/settings/byok" });
      }

      const { verifyAddress } = await import("./services/directMailService");

      // Read every lead first, so the checks that will reach Lob are counted
      // (and, on RangeMeridian's account, paid for) before the first one runs.
      const loaded = await Promise.all(leadIds.map(async (leadId) => ({ leadId, lead: await storage.getLead(org.id, leadId) })));
      const checkable = loaded.filter(({ lead }) => lead && lead.address && lead.city && lead.state && lead.zip).length;
      let charge: Awaited<ReturnType<typeof chargeHouseMail>> | null = null;
      if (lane.lane === "house" && checkable > 0) {
        try {
          charge = await chargeHouseMail({ organizationId: org.id, lane, units: checkable, externalEventId: `addrcheck:${org.id}:${crypto.randomUUID()}` });
        } catch (chargeErr) {
          if (!isHouseMailShort(chargeErr)) throw chargeErr;
          return Errors.paymentRequired(res, chargeErr.message, { purchaseUrl: "/usage", byokSettingsUrl: "/settings/byok" });
        }
      }

      const results: Array<{
        leadId: number;
        isValid: boolean;
        deliverability: string;
        errorMessage?: string;
      }> = [];
      
      let deliverable = 0;
      let undeliverable = 0;
      
      for (const { leadId, lead } of loaded) {
        if (!lead) {
          results.push({ leadId, isValid: false, deliverability: 'unknown', errorMessage: 'Lead not found' });
          undeliverable++;
          continue;
        }
        
        if (!lead.address || !lead.city || !lead.state || !lead.zip) {
          results.push({ leadId, isValid: false, deliverability: 'incomplete_address', errorMessage: 'Incomplete address information' });
          undeliverable++;
          continue;
        }

        try {
          const verificationResult = await verifyAddress({
            line1: lead.address,
            line2: undefined,
            city: lead.city,
            state: lead.state,
            zip: lead.zip,
          }, org.id, { purpose: "lead_address", lane });
          if (charge && verificationResult.errorMessage) {
            // Only a check Lob certainly did not run is returned.
            await refundUnbilledHouseMail(
              org.id,
              charge,
              { providerNotBilled: verificationResult.providerNotBilled === true },
              `Address check for lead ${leadId} did not run`,
              { amountCents: lane.lane === "house" ? lane.creditsPerPiece : 0, refundKey: `${charge.externalEventId}:lead:${leadId}:refund` },
            );
          }
          
          results.push({
            leadId,
            isValid: verificationResult.isValid,
            deliverability: verificationResult.deliverability,
            errorMessage: verificationResult.errorMessage,
          });
          
          if (verificationResult.isValid) {
            deliverable++;
          } else {
            undeliverable++;
          }
        } catch (error: any) {
          results.push({
            leadId,
            isValid: false,
            deliverability: 'error',
            errorMessage: error.message || 'Verification failed',
          });
          undeliverable++;
        }
      }
      
      res.json({
        total: leadIds.length,
        verified: results.length,
        deliverable,
        undeliverable,
        results,
      });
    } catch (error: any) {
      Errors.internal(res, error instanceof Error ? error : new Error(error.message || "Failed to verify addresses"));
    }
  });

  // ============================================
  // CAMPAIGN VARIANTS (A/B Test Framework)
  // ============================================

  // POST /api/campaigns/:id/variants — refused: no send ever split a campaign
  // between versions, so a second one would never reach anybody.
  api.post("/api/campaigns/:id/variants", isAuthenticated, getOrCreateOrg, requirePermission("canCreateCampaign"), async (_req, res) => {
    Errors.badRequest(res, AB_TESTS_NOT_RUN);
  });

  // GET /api/campaigns/:id/variants — list variants with performance stats
  api.get("/api/campaigns/:id/variants", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const campaignId = Number(routeParam(req.params.id));

      const campaign = await storage.getCampaign(org.id, campaignId);
      if (!campaign) return Errors.notFound(res, "Campaign");

      const variants = await db
        .select()
        .from(campaignVariants)
        .where(eq(campaignVariants.campaignId, campaignId));

      // Enrich each variant with computed rate stats
      const enriched = variants.map((v) => {
        const sent = v.sentCount ?? 0;
        return {
          ...v,
          openRate: sent > 0 ? Number(((v.openCount ?? 0) / sent * 100).toFixed(2)) : 0,
          clickRate: sent > 0 ? Number(((v.clickCount ?? 0) / sent * 100).toFixed(2)) : 0,
          responseRate: sent > 0 ? Number(((v.responseCount ?? 0) / sent * 100).toFixed(2)) : 0,
        };
      });

      res.json(enriched);
    } catch (err: any) {
      Errors.internal(res, err instanceof Error ? err : new Error(err.message));
    }
  });

  // POST /api/campaigns/:id/variants/:variantId/declare-winner
  // Marks a variant as winner; requires >10% better response rate than others AND >50 sends
  api.post("/api/campaigns/:id/variants/:variantId/declare-winner", isAuthenticated, getOrCreateOrg, requirePermission("canCreateCampaign"), async (req, res) => {
    try {
      const org = req.organization;
      const campaignId = Number(routeParam(req.params.id));
      const variantId = Number(routeParam(req.params.variantId));

      const campaign = await storage.getCampaign(org.id, campaignId);
      if (!campaign) return Errors.notFound(res, "Campaign");

      const variants = await db
        .select()
        .from(campaignVariants)
        .where(eq(campaignVariants.campaignId, campaignId));

      const winner = variants.find((v) => v.id === variantId);
      if (!winner) return Errors.notFound(res, "Variant");

      if (!abTestHasSends(variants.map((v) => v.sentCount))) {
        return Errors.badRequest(res, AB_TEST_NO_SENDS, { significant: false });
      }

      const winnerSent = winner.sentCount ?? 0;
      if (winnerSent < 50) {
        return Errors.badRequest(res, "Winner must have at least 50 sends before declaring winner.", {
          error: "Not enough data",
          message: "Winner must have at least 50 sends before declaring winner.",
          significant: false,
        });
      }

      const winnerRate = winnerSent > 0 ? (winner.responseCount ?? 0) / winnerSent : 0;
      const others = variants.filter((v) => v.id !== variantId);

      // Check >10% better response rate than ALL other variants
      for (const other of others) {
        const otherSent = other.sentCount ?? 0;
        const otherRate = otherSent > 0 ? (other.responseCount ?? 0) / otherSent : 0;
        if (winnerRate <= otherRate * 1.10) {
          return Errors.badRequest(res, "Winner must have >10% better response rate than all other variants.", {
            significant: false,
            winnerRate: Number((winnerRate * 100).toFixed(2)),
            comparedRate: Number((otherRate * 100).toFixed(2)),
          });
        }
      }

      // Mark winner, clear other winners
      await db
        .update(campaignVariants)
        .set({ isWinner: false })
        .where(eq(campaignVariants.campaignId, campaignId));

      const [updated] = await db
        .update(campaignVariants)
        .set({ isWinner: true })
        .where(eq(campaignVariants.id, variantId))
        .returning();

      res.json({
        success: true,
        significant: true,
        winner: updated,
        winnerResponseRate: Number((winnerRate * 100).toFixed(2)),
      });
    } catch (err: any) {
      Errors.internal(res, err instanceof Error ? err : new Error(err.message));
    }
  });

  // GET /api/campaigns/:id/ab-analysis — returns which variant is winning, confidence, recommendation
  api.get("/api/campaigns/:id/ab-analysis", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const campaignId = Number(routeParam(req.params.id));

      const campaign = await storage.getCampaign(org.id, campaignId);
      if (!campaign) return Errors.notFound(res, "Campaign");

      const variants = await db
        .select()
        .from(campaignVariants)
        .where(eq(campaignVariants.campaignId, campaignId));

      if (variants.length === 0) {
        return res.json({
          hasVariants: false,
          message: AB_TESTS_NOT_RUN,
          recommendation: null,
        });
      }

      if (!abTestHasSends(variants.map((v) => v.sentCount))) {
        return res.json({ hasVariants: true, variants, isSignificant: false, hasEnoughData: false, confidenceLabel: "No recorded sends", recommendation: AB_TEST_NO_SENDS });
      }

      const enriched = variants.map((v) => {
        const sent = v.sentCount ?? 0;
        const responseRate = sent > 0 ? (v.responseCount ?? 0) / sent : 0;
        return { ...v, responseRate, sent };
      });

      // Sort by response rate descending
      enriched.sort((a, b) => b.responseRate - a.responseRate);
      const top = enriched[0];
      const minSends = Math.min(...enriched.map((v) => v.sent));
      const hasEnoughData = minSends >= 50;

      // Significant if top variant is >10% better than all others AND each has >50 sends
      let isSignificant = false;
      if (hasEnoughData && enriched.length >= 2) {
        const second = enriched[1];
        isSignificant = top.responseRate > second.responseRate * 1.10;
      }

      const confidenceLabel = !hasEnoughData
        ? "Insufficient data (need 50+ sends per variant)"
        : isSignificant
        ? "Ahead by more than 10%, with 50+ sends each. This is a simple threshold, not a statistical test."
        : "Too close to call yet";

      res.json({
        hasVariants: true,
        variants: enriched.map((v) => ({
          ...v,
          responseRatePct: Number((v.responseRate * 100).toFixed(2)),
        })),
        leadingVariant: {
          id: top.id,
          name: top.name,
          responseRatePct: Number((top.responseRate * 100).toFixed(2)),
        },
        isSignificant,
        confidenceLabel,
        hasEnoughData,
        recommendation: isSignificant
          ? `Declare "${top.name}" as winner — it has a ${Number((top.responseRate * 100).toFixed(2))}% response rate.`
          : hasEnoughData
          ? `"${top.name}" is ahead, but not by enough to pick a winner. Keep sending.`
          : `Not enough data yet. Each variant needs at least 50 sends (current minimum: ${minSends}).`,
      });
    } catch (err: any) {
      Errors.internal(res, err instanceof Error ? err : new Error(err.message));
    }
  });

  // Stands in for a lead in a test email. Marked, so nobody takes it for a real one.
  const TEST_SEND_SAMPLE = {
    firstName: "Sam",
    lastName: "Sample",
    email: "sam.sample@example.com",
    county: "Sample",
    state: "TX",
  };

  // POST /api/campaigns/:id/test-send — send a single test email to the current user
  api.post("/api/campaigns/:id/test-send", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const user = req.user;
      const campaign = await storage.getCampaign(org.id, Number(routeParam(req.params.id)));
      if (!campaign) return Errors.notFound(res, "Campaign");

      const userEmail = user.email || user?.email;
      if (!userEmail) {
        return Errors.badRequest(res, "No email address found for current user");
      }

      const { emailService } = await import("./services/emailService");

      // The subject the recipients will read, by the send's own rule.
      const subject = (campaign.subject || campaign.name || "").trim();
      // Same source as the real send. A test that renders a placeholder instead
      // of the campaign's actual content cannot tell the operator what their
      // recipients will see, which is the only thing a test send is for.
      const testBody = (campaign.content ?? "").trim();
      if (!testBody) {
        return Errors.badRequest(
          res,
          "This campaign has no content yet, so a test send would show you a placeholder " +
            "rather than your message. Add the content and try again.",
          { campaignId: campaign.id },
        );
      }
      // A test of copy the send would refuse is refused the same way, so the
      // person finds out now and not on the day of the send.
      const copyRefusal = campaignCopyRefusal("email", [["subject", subject], ["content", testBody]]);
      if (copyRefusal) return Errors.badRequest(res, copyRefusal.message, { campaignId: campaign.id, ...copyRefusal });
      const filled = (text: string) => fillMergeTokens(text, "email", TEST_SEND_SAMPLE);

      const result = await emailService.sendEmail({
        to: userEmail,
        subject: `[TEST] ${filled(subject)}`,
        html: filled(customerCopyToHtml(testBody)),
        text: isHtmlCopy(testBody) ? undefined : filled(testBody),
        organizationId: org.id,
      });
      // sendEmail returns a refusal, it does not throw one.
      if (!result.success) {
        return Errors.badRequest(res, `The test email was not sent. ${result.error ?? "The email service gave no reason."}`, { sent: 0 });
      }

      res.json({ success: true, to: userEmail, result });
    } catch (err: any) {
      Errors.internal(res, err instanceof Error ? err : new Error(err.message || "Test send failed"));
    }
  });

  // POST /api/campaigns/:id/send-email — send email campaign to selected leads
  // DEFECT-0047: Upfront atomic credit deduction + per-recipient dedup
  // idempotencyMiddleware, as on the SMS and direct-mail siblings: a replayed
  // request must not send (and charge) the batch twice.
  api.post("/api/campaigns/:id/send-email", isAuthenticated, getOrCreateOrg, requirePermission("canCreateCampaign"), idempotencyMiddleware, async (req, res) => {
    try {
      const org = req.organization;
      const campaignId = parseInt(routeParam(req.params.id));
      // De-duplicated BEFORE anything is counted: a repeated id used to be
      // charged twice and then skipped by the in-loop dedup without a refund.
      const rawLeadIds = (req.body as { leadIds?: unknown }).leadIds;
      const leadIds = Array.isArray(rawLeadIds) ? Array.from(new Set(rawLeadIds as number[])) : [];

      if (!leadIds || leadIds.length === 0) {
        return Errors.badRequest(res, "No recipients specified");
      }

      const campaign = await storage.getCampaign(org.id, campaignId);
      if (!campaign) return Errors.notFound(res, "Campaign");
      if (campaign.type !== "email") {
        return Errors.badRequest(res, "Campaign is not an email campaign");
      }

      // Recipient eligibility. Each lead lands in exactly one bucket, and the
      // response reports every bucket — a send that quietly drops a recipient
      // reads to the customer exactly like a send that reached them.
      //   1. no email address;
      //   2. not contactable by email — doNotContact or no consent, by the
      //      canonical per-channel rule (canSendViaChannel), the same check the
      //      sequence processor and workflow engine run before an email;
      //   3. on the suppression list (bounce / complaint / unsubscribe);
      //   4. already sent this campaign.
      // None of the skipped recipients is charged.
      const { canSendViaChannel } = await import("./services/tcpaCompliance");
      const { filterSuppressed } = await import("./services/emailSuppressions");
      // A repeated leadId is ONE recipient — charged once, counted once.
      const allLeads = await Promise.all(
        Array.from(new Set(leadIds)).map(id => storage.getLead(org.id, id))
      );
      const skippedNoEmail: number[] = [];
      const skippedNotContactable: Array<{ leadId: number; reason: string }> = [];
      const skippedSuppressed: number[] = [];
      const contactable = [] as NonNullable<(typeof allLeads)[number]>[];
      for (const lead of allLeads) {
        if (!lead) continue;
        if (!lead.email || !lead.email.trim()) {
          skippedNoEmail.push(lead.id);
          continue;
        }
        const check = canSendViaChannel(lead, "email");
        if (!check.allowed) {
          skippedNotContactable.push({ leadId: lead.id, reason: check.reason || "Not contactable by email" });
          continue;
        }
        contactable.push(lead);
      }
      const suppression = await filterSuppressed(contactable.map(l => l.email!));
      const suppressedSet = new Set(suppression.suppressed);
      const validLeads = contactable.filter(l => {
        if (suppressedSet.has(l.email!.trim().toLowerCase())) {
          skippedSuppressed.push(l.id);
          return false;
        }
        return true;
      });

      if (validLeads.length === 0) {
        return Errors.badRequest(
          res,
          "None of the selected leads can be emailed, so nothing was sent and nothing was charged.",
          {
            skipped: {
              noEmail: skippedNoEmail.length,
              notContactable: skippedNotContactable,
              suppressed: skippedSuppressed.length,
            },
          },
        );
      }

      // DEFECT-0047: Per-recipient dedup — check which leads already received
      // this campaign (via campaign_delivery_events) and skip them. A row
      // recording that a send did NOT happen (failed) is not a delivery, so it
      // does not block the retry that the failure's refund paid for.
      const existingDeliveries = await db
        .select({ leadId: campaignDeliveryEvents.leadId })
        .from(campaignDeliveryEvents)
        .where(
          and(
            eq(campaignDeliveryEvents.campaignId, campaignId),
            eq(campaignDeliveryEvents.channel, "email"),
            notInArray(campaignDeliveryEvents.status, [...NOT_DELIVERED_STATUSES])
          )
        );
      const alreadySentLeadIds = new Set(existingDeliveries.map(d => d.leadId));
      const dedupedLeads = validLeads.filter(l => !alreadySentLeadIds.has(l.id));
      const skippedDuplicates = validLeads.length - dedupedLeads.length;

      if (dedupedLeads.length === 0) {
        return Errors.badRequest(res, "All recipients have already been sent this campaign");
      }

      const { emailService, counterpartyEmailIdentityStatus } = await import("./services/emailService");

      // No platform-branded fallback on the counterparty lane. This read
      // `|| "Message from RangeMeridian"`, and the send below is `purpose: 'counterparty'`
      // in a per-lead loop — so a campaign with no subject and no name put
      // RangeMeridian's name in the subject line of every email a customer sent to
      // their own leads. Same shape as the communications.ts default fixed
      // alongside it, on the higher-volume surface.
      //
      // Refuse rather than invent: a campaign with nothing to put in a subject
      // line is not a campaign RangeMeridian should complete on the customer's behalf
      // under a name that is not theirs.
      // `subject` IS a real column of campaigns; the cast was spurious. Removed
      // 2026-08-21 — an unnecessary `as any` is how the four ghost content
      // fields beside it went unnoticed, so they do not get to stay for tidiness.
      // Falling back to the campaign's name for a SUBJECT is legitimate (it is a
      // title); falling back to it for the BODY is what shipped a defect.
      const subject = (campaign.subject || campaign.name || "").trim();
      if (!subject) {
        return Errors.badRequest(
          res,
          "This campaign has no subject and no name, so there is nothing to put in the " +
            "subject line. RangeMeridian will not substitute its own name on mail you are sending " +
            "to your leads — add a subject to the campaign and send again.",
          { campaignId: campaign.id },
        );
      }
      // `campaigns.content` is the column the customer's composed body lives in —
      // the direct-mail path in this same file reads it (see the letter/postcard
      // send above). The email and SMS paths reached past it for
      // `templateContent`, `htmlContent`, `textContent` and `smsBody`, NONE of
      // which are columns of `campaigns`. Every one resolved to `undefined`, so
      // the chain fell through to `campaign.name` and every recipient of every
      // email and SMS campaign received the campaign's INTERNAL NAME instead of
      // the message the customer wrote. Found 2026-08-21 by the ghost-field
      // sweep (ledger 64).
      const body = (campaign.content ?? "").trim();
      if (!body) {
        return Errors.badRequest(
          res,
          "This campaign has no content, so there is nothing to send. RangeMeridian will not " +
            "substitute the campaign's name as the message body — add the email content " +
            "to the campaign and send again.",
          { campaignId: campaign.id },
        );
      }
      // A token the email send does not fill would reach the recipient as
      // literal braces. Refused before any credit moves (DEFECT-0169). The
      // subject is filled from the same table as the body.
      const copyRefusal = campaignCopyRefusal("email", [["subject", subject], ["content", body]]);
      if (copyRefusal) return Errors.badRequest(res, copyRefusal.message, { campaignId: campaign.id, ...copyRefusal });
      const htmlTemplate = customerCopyToHtml(body);

      // BYO send rail (founder decision 2026-07-17): counterparty mail goes out
      // under the org's OWN identity or not at all, and the transport refuses
      // every message when the org has none. Ask the SAME resolver the
      // transport asks, BEFORE any credit moves, so a campaign with no identity
      // is refused up front with a next step — not charged, looped over, and
      // reported as a send. Simulation never reaches the transport's guard, so
      // it is not refused here either (mirrors the SMS path below).
      const simulated = shouldSimulate("email", org);
      const identity = await counterpartyEmailIdentityStatus(org.id);
      if (!simulated && !identity.canSend) {
        return Errors.badRequest(
          res,
          "Nothing was sent and nothing was charged: campaign email goes out under your own " +
            "sending identity, and this organization has no verified sending domain or connected " +
            "email account yet. RangeMeridian does not email your leads from its own address. " +
            "Verify your sending domain (contact support to set it up), then send again.",
          { reason: "no_counterparty_email_identity", sent: 0, charged: 0 },
        );
      }

      // Charging. The org's OWN SES account carries the send when it is
      // connected — that is the customer's provider spend, so RangeMeridian charges
      // nothing for it (same rule as BYO SMS). Otherwise 1¢ per recipient is
      // deducted UPFRONT atomically (DEFECT-0047: WHERE balance >= amount, so
      // the check and the deduct cannot race), and every send that does not go
      // out is refunded below.
      const costPerEmail = CAMPAIGN_SEND_PRICE_CREDITS.email; // shared with Pax's quote (services/sendPricing)
      const chargeable = !req.isFounder && !identity.ownSesCredentials && !simulated;
      const totalCost = chargeable ? dedupedLeads.length * costPerEmail : 0;
      // What the debit ACTUALLY took, not what we expected it to: the founder
      // bypass debits 0 and must never be refunded a charge it did not pay
      // (same rule as the direct-mail path).
      let debited = false;
      if (chargeable) {
        const deductResult = await creditService.deductCredits(
          org.id, totalCost, `Campaign email send: ${campaign.name} (${dedupedLeads.length} recipients)`
        );
        if (!deductResult) {
          // A credit shortage, not a rate limit — same 429 and amounts as before.
          return refuseCreditShortage(res, {
            status: 429,
            what: "This email send",
            requiredCents: totalCost,
            balanceCents: await creditService.getBalance(org.id).catch(() => 0),
            details: { needed: totalCost, action: "email_send", recipients: dedupedLeads.length },
            orElse: "connect your own email sending account",
            docsSlug: "limit-email-credits",
          });
        }
        debited = Number(deductResult.amountCents ?? 0) !== 0;
      }

      // Send emails with rate limiting. The transport's verdict is the
      // send's verdict: sendEmail RETURNS `{ success: false }` for a refused or
      // rejected message (identity, suppression, warm-up cap, SES rejection) —
      // it does not throw — so ignoring the result counted every refusal as
      // sent, charged for it, and recorded it as delivered.
      const results = { sent: 0, failed: 0, refundedCents: 0, errors: [] as string[] };

      // A recipient that was charged and not sent: record the outcome and
      // return its charge in ONE transaction, so neither can exist without the
      // other (a crash between them used to keep the money for a failed send,
      // or — the batch refund ran after the loop — keep it for every failure
      // in a batch that died part-way).
      const recordFailure = async (leadId: number, email: string | null, reason: string, errorType?: string) => {
        results.failed++;
        results.errors.push(`${email ?? `lead ${leadId}`}: ${reason}`);
        await db.transaction(async (rawTx) => {
          const tx = rawTx as unknown as PrimaryDb;
          await tx.insert(campaignDeliveryEvents).values({
            campaignId,
            leadId,
            channel: "email",
            status: "failed",
            sentAt: null,
            statusUpdatedAt: clock.now(),
            metadata: { reason, errorType: errorType ?? null },
          });
          if (debited) {
            await creditService.addCredits(
              org.id, costPerEmail, "refund",
              `Refund: campaign email to lead ${leadId} was not sent (${campaign.name})`,
              { campaignId, leadId, channel: "email" },
              { tx },
            );
          }
        });
        if (debited) results.refundedCents += costPerEmail;
      };

      // Recipients whose charge is settled: sent (kept) or failed (refunded
      // with its record). If the loop dies part-way, everyone NOT settled was
      // charged for an attempt that never finished — they are refunded before
      // the error propagates.
      let settled = 0;
      try {
        for (const lead of dedupedLeads) {
          // Merge tokens, from the one table the preflight and the form read.
          const tokenValues = {
            firstName: salutationName(lead),
            lastName: lead.lastName || "",
            email: lead.email || "",
            county: (lead as any).county || "",
            state: (lead as any).state || "",
          };
          // A lead's own words are words: never markup inside the message.
          const htmlValues = {
            firstName: escapeHtmlText(tokenValues.firstName),
            lastName: escapeHtmlText(tokenValues.lastName),
            email: escapeHtmlText(tokenValues.email),
            county: escapeHtmlText(tokenValues.county),
            state: escapeHtmlText(tokenValues.state),
          };
          const html = fillMergeTokens(htmlTemplate, "email", htmlValues);
          const recipientSubject = fillMergeTokens(subject, "email", tokenValues);

          // The transport's verdict is the send's verdict: sendEmail RETURNS
          // `{ success: false }` for a refused or rejected message (identity,
          // suppression, warm-up cap, SES rejection) — it does not throw.
          let sendResult: { success: boolean; error?: string; errorType?: string };
          try {
            sendResult = await emailService.sendEmail({
              to: lead.email!,
              subject: recipientSubject,
              html,
              // Lead-threaded: a reply resolves to the lead via the inbound seam.
              replyTo: await leadReplyToAddress(lead.id, org.id),
              organizationId: org.id,
              isCampaignEmail: true,
              // Deal mail: campaign send to a customer's lead — org identity required.
              purpose: 'counterparty',
            });
          } catch (err: any) {
            sendResult = { success: false, error: err?.message ?? String(err) };
          }

          if (!sendResult.success) {
            await recordFailure(lead.id, lead.email, sendResult.error ?? "not sent", sendResult.errorType);
            settled++;
            continue;
          }

          results.sent++;
          settled++;
          // Counted as each one goes, so a restart part-way loses none of them.
          await storage
            .recordCampaignSends(org.id, campaignId, 1, "sent")
            .catch((e: unknown) => logger.error(`[campaigns] email to lead ${lead.id} went out but was not counted`, e instanceof Error ? e : undefined));
          // Record the delivery for future dedup. Its OWN try/catch: the email
          // already went out, so a failed insert must not turn a sent message
          // into a refunded one.
          try {
            await db.insert(campaignDeliveryEvents).values({
              campaignId,
              leadId: lead.id,
              channel: "email",
              status: "sent",
            });
          } catch (insErr) {
            logger.warn(`[campaigns] delivery-event insert failed after a sent email (lead ${lead.id}, campaign ${campaignId}): ${String(insErr)}`);
          }

          // Rate limit: 5 emails per second
          if ((results.sent + results.failed) % 5 === 0) {
            await new Promise(r => setTimeout(r, 200));
          }
        }
      } catch (loopErr) {
        const unsettled = dedupedLeads.length - settled;
        if (debited && unsettled > 0) {
          await creditService
            .addCredits(
              org.id, unsettled * costPerEmail, "refund",
              `Refund: ${unsettled} campaign email(s) not attempted — the send stopped part-way (${campaign.name})`,
              { campaignId, channel: "email", unsettled },
            )
            .catch((e) => logger.error("[campaigns] refund after an interrupted email send did not post", e instanceof Error ? e : undefined));
        }
        throw loopErr;
      }

      const refunded = results.refundedCents;
      if (refunded > 0) {
        logger.info(`[campaigns] Refunded ${refunded}¢ for ${results.failed} failed email sends in campaign ${campaignId}`);
      }

      // Lenore §1 — value-event telemetry. First mailer sent via email
      // channel (distinct from first_letter_sent which is postcard).
      // Only counts if at least one recipient succeeded. Idempotent.
      if (results.sent > 0) {
        try {
          const { recordActivationEventAsync } = await import("./services/activation");
          recordActivationEventAsync({
            orgId: org.id,
            userId: (req as AuthenticatedRequest).user?.id ?? null,
            eventName: "first_mailer_sent",
            eventValue: { campaignId, channel: "email", recipients: results.sent },
          });
        } catch { /* non-fatal */ }
      }

      const skippedCount =
        skippedNoEmail.length + skippedNotContactable.length + skippedSuppressed.length + skippedDuplicates;
      res.json({
        success: results.sent > 0,
        message:
          `${results.sent} sent, ${results.failed} failed${results.failed > 0 && refunded > 0 ? " (refunded)" : ""}, ` +
          `${skippedCount} skipped.`,
        sent: results.sent,
        failed: results.failed,
        skippedDuplicates,
        skipped: {
          noEmail: skippedNoEmail.length,
          notContactable: skippedNotContactable,
          suppressed: skippedSuppressed.length,
          alreadySent: skippedDuplicates,
        },
        // The branch-#328 names for the same buckets/amounts, kept for its clients.
        excluded: { doNotContact: skippedNotContactable.length, suppressed: skippedSuppressed.length },
        refunded,
        chargedCents: (debited ? totalCost : 0) - refunded,
        refundedCents: refunded,
        total: allLeads.filter(Boolean).length,
        errors: results.errors.slice(0, 10),
      });
    } catch (err: any) {
      Errors.internal(res, err instanceof Error ? err : new Error(err.message || "Email send failed"));
    }
  });

  // POST /api/campaigns/:id/send-sms — send SMS campaign to selected leads
  // DEFECT-0047: Upfront atomic credit deduction + per-recipient dedup
  // TCPA: idempotencyMiddleware prevents replay-based double-send (a
  // single Twilio call costs ~$0.008 + ledger debit + a $1500 statutory
  // violation if the second send happens after a STOP was processed
  // between attempts). Lens 14 flagged the missing middleware.
  api.post("/api/campaigns/:id/send-sms", isAuthenticated, getOrCreateOrg, requirePermission("canCreateCampaign"), idempotencyMiddleware, async (req, res) => {
    try {
      const org = req.organization;
      const campaignId = parseInt(routeParam(req.params.id));
      const { leadIds } = req.body as { leadIds: number[] };

      if (!leadIds || leadIds.length === 0) {
        return Errors.badRequest(res, "No recipients specified");
      }

      const campaign = await storage.getCampaign(org.id, campaignId);
      if (!campaign) return Errors.notFound(res, "Campaign");

      // Get leads with phone numbers. A repeated leadId is ONE recipient —
      // charged once (the upfront deduct counts this list).
      const allLeads = await Promise.all(
        Array.from(new Set(leadIds)).map(id => storage.getLead(org.id, id))
      );
      const validLeads = allLeads.filter(l => l && l.phone);

      if (validLeads.length === 0) {
        return Errors.badRequest(res, "No recipients with valid phone numbers");
      }

      // ── TCPA CONSENT GATE (mandatory pre-filter) ────────────────────────
      // Drop any lead missing express written consent, marked DNC, or who
      // ever sent a STOP keyword. Each blocked send carries $500-$1500 in
      // statutory damages — this filter is the difference between a
      // routine batch and a class-action exhibit. Per-channel check uses
      // canSendViaChannel() which respects doNotContact + tcpaConsent.
      const { canSendViaChannel, isWithinQuietHoursForLead } = await import("./services/tcpaCompliance");
      const tcpaBlocked: Array<{ leadId: number; phone: string; reason: string }> = [];
      const quietHoursBlocked: Array<{ leadId: number; phone: string; reason: string }> = [];
      const tcpaCleared = validLeads.filter((l) => {
        const check = canSendViaChannel(l!, "sms");
        if (!check.allowed) {
          tcpaBlocked.push({ leadId: l!.id, phone: l!.phone || "", reason: check.reason || "TCPA blocked" });
          return false;
        }
        return true;
      });
      // Per-recipient quiet-hours check — uses lead.timezone if set,
      // otherwise area-code inference (see tcpaCompliance.ts header).
      // Area-code is NOT a legally reliable signal — every batch send
      // should prompt the user to add `timezone` to imported leads.
      const recipientReady = tcpaCleared.filter((l) => {
        const qh = isWithinQuietHoursForLead(l! as any);
        if (qh.blocked) {
          quietHoursBlocked.push({ leadId: l!.id, phone: l!.phone || "", reason: qh.reason || "Quiet hours" });
          return false;
        }
        return true;
      });

      if (recipientReady.length === 0) {
        return Errors.badRequest(
          res,
          `No recipients eligible. TCPA-blocked: ${tcpaBlocked.length}. Quiet-hours blocked: ${quietHoursBlocked.length}.`,
          { tcpaBlocked, quietHoursBlocked }
        );
      }

      // DEFECT-0047: Per-recipient dedup — check which leads already received
      // this campaign via SMS and skip them
      const existingDeliveries = await db
        .select({ leadId: campaignDeliveryEvents.leadId })
        .from(campaignDeliveryEvents)
        .where(
          and(
            eq(campaignDeliveryEvents.campaignId, campaignId),
            eq(campaignDeliveryEvents.channel, "sms")
          )
        );
      const alreadySentLeadIds = new Set(existingDeliveries.map(d => d.leadId));
      const dedupedLeads = recipientReady.filter(l => !alreadySentLeadIds.has(l!.id));
      const skippedDuplicates = recipientReady.length - dedupedLeads.length;

      if (dedupedLeads.length === 0) {
        return Errors.badRequest(res, "All TCPA-eligible recipients have already been sent this campaign via SMS");
      }

      // DEFECT-0047: Deduct credits UPFRONT atomically to prevent TOCTOU race.
      // MMS costs more than SMS (carrier surcharges + Twilio media hosting),
      // so charge per-recipient by whether the campaign has any media URLs.
      const costPerSms = CAMPAIGN_SEND_PRICE_CREDITS.sms; // shared with Pax's quote (services/sendPricing)
      const costPerMms = CAMPAIGN_SEND_PRICE_CREDITS.mms; // MMS carries the carrier media surcharge
      const campaignMediaUrls = (campaign as any).mediaUrls as string[] | null | undefined;
      const hasMms = !!(campaignMediaUrls && campaignMediaUrls.length > 0);
      const perRecipientCost = hasMms ? costPerMms : costPerSms;
      // The content check runs BEFORE any credit moves: it used to run after
      // the deduct and return without a refund.
      // `campaigns.content` is the column the customer's composed body lives in —
      // the direct-mail path in this same file reads it (see the letter/postcard
      // send above). The email and SMS paths reached past it for
      // `templateContent`, `htmlContent`, `textContent` and `smsBody`, NONE of
      // which are columns of `campaigns`. Every one resolved to `undefined`, so
      // the chain fell through to `campaign.name` and every recipient of every
      // email and SMS campaign received the campaign's INTERNAL NAME instead of
      // the message the customer wrote. Found 2026-08-21 by the ghost-field
      // sweep (ledger 64).
      const messageBody = (campaign.content ?? "").trim();
      if (!messageBody) {
        return Errors.badRequest(
          res,
          "This campaign has no content, so there is nothing to text. RangeMeridian will not " +
            "substitute the campaign's name as the message body — add the SMS content to " +
            "the campaign and send again.",
          { campaignId: campaign.id },
        );
      }
      // A token the SMS send does not fill would reach the recipient as
      // literal braces. Refused before any credit moves (DEFECT-0169).
      const copyRefusal = campaignCopyRefusal("sms", [["content", messageBody]]);
      if (copyRefusal) return Errors.badRequest(res, copyRefusal.message, { campaignId: campaign.id, ...copyRefusal });

      // BYO billing: a text that goes out on the org's OWN Twilio/SMS number is
      // the customer's provider spend — they pay the carrier directly — so
      // RangeMeridian charges nothing for it (creditPool's BYOK bypass, and what the
      // help text promises). The deduct below ran unconditionally, so every BYO
      // text was billed twice. `orgHasConnectedSmsIdentity` is the same check
      // the send path uses to pick the number, so the charge follows the
      // account that actually carries the message.
      const simulated = shouldSimulate("sms", org);
      const byoSms = await orgHasConnectedSmsIdentity(org.id);

      // "Be the rail, not the provider" (founder ruling 2026-07-29): campaign
      // SMS is COUNTERPARTY traffic and must run on the org's OWN connected
      // (BYO) Twilio identity. The comms router falls back to the platform
      // TWILIO_* account when no BYO is connected (that account is system-mail
      // only) — so refuse the whole batch here, before any credit moves, rather
      // than send counterparty texts on RangeMeridian's account.
      if (!simulated && !byoSms) {
        return Errors.badRequest(
          res,
          "Connect your own Twilio/SMS number before sending campaign texts — RangeMeridian does not send counterparty SMS on the platform account.",
          { reason: "no_byo_sms_identity" },
        );
      }

      const chargeable = !req.isFounder && !byoSms && !simulated;
      const totalCost = chargeable ? dedupedLeads.length * perRecipientCost : 0;

      if (chargeable) {
        const deductResult = await creditService.deductCredits(
          org.id, totalCost, `Campaign SMS send: ${campaign.name} (${dedupedLeads.length} recipients)`
        );
        if (!deductResult) {
          // A credit shortage, not a rate limit — same 429 and amounts as before.
          return refuseCreditShortage(res, {
            status: 429,
            what: "This SMS send",
            requiredCents: totalCost,
            balanceCents: await creditService.getBalance(org.id).catch(() => 0),
            details: { needed: totalCost, action: "sms_send", recipients: dedupedLeads.length },
            docsSlug: "limit-sms-credits",
          });
        }
      }

      // Audit F-21-1/F-21-2: campaign SMS now sends through sendOrgSMS →
      // commsRouter, which runs the Searchbug DNC/litigator scrub, quiet hours,
      // consent and the contact-frequency cap — the raw Twilio call bypassed
      // every one. TWILIO_PHONE_NUMBER is read only to label simulated sends.
      const twilioPhone = process.env.TWILIO_PHONE_NUMBER ?? "byo";

      // Send SMS messages with in-memory dedup for this execution
      const sentInExecution = new Set<number>();
      const results = { sent: 0, failed: 0, errors: [] as string[] };
      // SIMULATION_MODE / org.settings.simulationMode (`simulated`, above) is a
      // global kill-switch that must hold on the campaign batch path too
      // (caught 2026-05-10).

      for (const lead of dedupedLeads) {
        // In-memory dedup for this execution
        if (sentInExecution.has(lead!.id)) continue;

        try {
          let body = fillMergeTokens(messageBody, "sms", {
            firstName: salutationName(lead!),
            lastName: lead!.lastName || "",
            county: (lead as any).county || "",
          });

          if (simulated) {
            await recordSimulatedAction(
              "sms",
              "campaign_batch_send",
              {
                to: lead!.phone,
                from: twilioPhone,
                body,
                campaignId,
                leadId: lead!.id,
                mediaUrls: hasMms ? campaignMediaUrls : undefined,
              },
              org
            );
          } else {
            // Real send through the gated choke point (DNC + frequency + BYO).
            const sendResult = await sendOrgSMS({
              organizationId: org.id,
              to: lead!.phone!,
              message: body,
              mediaUrls: hasMms ? campaignMediaUrls : undefined,
              purpose: "prospecting",
              leadId: lead!.id,
            });
            if (!sendResult.success) {
              // Not delivered (DNC/consent/quiet-hours block, or no connected
              // SMS identity). Count it as failed and let the SINGLE post-loop
              // batch refund below credit every failed recipient exactly once.
              // Do NOT also refund inline here — that double-refunded blocked
              // recipients (they are counted in results.failed AND were batch-
              // refunded), minting credits. Audit F-17-1 completeness pass.
              results.failed++;
              results.errors.push(`${lead!.phone}: ${sendResult.error ?? "send blocked"}`);
              continue;
            }
          }
          results.sent++;
          sentInExecution.add(lead!.id);

          // Record delivery event for future dedup. Its OWN try/catch: the SMS
          // already went out, so a failed dedup insert must NOT fall through to
          // the outer catch (which would results.failed++ a sent message and
          // then refund it — an under-charge). Adjacent hardening surfaced while
          // fixing the refund path (audit F-17-1 completeness pass).
          try {
            await db.insert(campaignDeliveryEvents).values({
              campaignId,
              leadId: lead!.id,
              channel: "sms",
              status: "sent",
            });
          } catch (insErr) {
            logger.warn(`[campaigns] delivery-event insert failed after a sent SMS (lead ${lead!.id}, campaign ${campaignId}): ${String(insErr)}`);
          }
        } catch (err: any) {
          results.failed++;
          results.errors.push(`${lead!.phone}: ${err.message}`);
        }

        // Rate limit: 1 SMS per second (Twilio limit)
        await new Promise(r => setTimeout(r, 1000));
      }

      // DEFECT-0047: Refund credits for failed sends — use the same
      // per-recipient cost we deducted upfront (MMS or SMS).
      if (chargeable && results.failed > 0) {
        const refundAmount = results.failed * perRecipientCost;
        await creditService.addCredits(
          org.id, refundAmount, "refund",
          `Refund for ${results.failed} failed ${hasMms ? "MMS" : "SMS"}(es) in campaign: ${campaign.name}`
        );
        logger.info(`[campaigns] Refunded ${refundAmount}¢ for ${results.failed} failed ${hasMms ? "MMS" : "SMS"} sends in campaign ${campaignId}`);
      }

      // Update campaign stats: add what went out to `totalSent` and mark it
      // sent. A batch where nothing went out is not "sent" and adds nothing.
      if (results.sent > 0) {
        await storage.recordCampaignSends(org.id, campaignId, results.sent, "sent");
      }

      // Lenore §1 — value-event telemetry. First mailer sent via SMS
      // channel. Same canonical event as email; the (orgId, eventName)
      // uniqueness in activation_events prevents double-fire across
      // channels — whichever fires first wins.
      if (results.sent > 0) {
        try {
          const { recordActivationEventAsync } = await import("./services/activation");
          recordActivationEventAsync({
            orgId: org.id,
            userId: (req as AuthenticatedRequest).user?.id ?? null,
            eventName: "first_mailer_sent",
            eventValue: { campaignId, channel: "sms", recipients: results.sent },
          });
        } catch { /* non-fatal */ }
      }

      res.json({
        success: results.sent > 0,
        sent: results.sent,
        failed: results.failed,
        skippedDuplicates,
        tcpaBlocked: tcpaBlocked.length,
        quietHoursBlocked: quietHoursBlocked.length,
        tcpaBlockedSamples: tcpaBlocked.slice(0, 5),
        quietHoursBlockedSamples: quietHoursBlocked.slice(0, 5),
        // What this batch actually cost: 0 when it rode the org's own number.
        chargedCents: chargeable ? totalCost - results.failed * perRecipientCost : 0,
        billedTo: byoSms ? "your_own_sms_account" : "acreos_credits",
        total: validLeads.length,
        errors: results.errors.slice(0, 10),
      });
    } catch (err: any) {
      Errors.internal(res, err instanceof Error ? err : new Error(err.message || "SMS send failed"));
    }
  });


}
