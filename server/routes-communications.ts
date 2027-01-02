import type { Express, Response } from "express";
import { storage, db } from "./storage";
import { z } from "zod";
import { eq, and, desc, isNull } from "drizzle-orm";
import {
  insertMailSenderIdentitySchema, editMailSenderIdentitySchema, insertMailingOrderSchema,
  insertWorkflowSchema, WORKFLOW_TRIGGER_EVENTS, WORKFLOW_ACTION_TYPES,
  workflows, workflowRuns, leads,
} from "@shared/schema";
import { isAuthenticated } from "./auth";
import { getOrCreateOrg } from "./middleware/getOrCreateOrg";
import { Errors, sendError } from "./utils/errors";
import { answerWriteFailure } from "./utils/writeFailure";
// Bulk export is an exfiltration boundary, not a convenience.
import { attachPermissionContext, getUserPermissionContext, requirePermission } from "./utils/permissions";
import { assertAssignedLeadWritable } from "./utils/assignedLeadGate";
import { workflowCanSend } from "@shared/workflows/workflowCanSend";
import { plainTextToHtml } from "@shared/outreach/plainTextHtml";
import { tallyRunStatuses } from "@shared/workflows/runGaps";
import { latestRunsByWorkflow } from "./storage/workflowLatestRuns";
import { omitProtectedFields, omitServerOwnedFields } from "./utils/updatePayload";
import { logger } from "./utils/logger";
import { usageMeteringService, creditService } from "./services/credits";
import { workflowEngine, LAND_INVESTING_WORKFLOW_TEMPLATES } from "./services/workflow-engine";
import { processMentions } from "./services/mentionService";
import { clock } from "./utils/clock";
import { withoutOthersTickets } from "./services/support/ticketAccess";
import { activityForViewer } from "./services/activityForViewer";
import { assignedLeadScopeForRequest, leadViewerForRequest } from "./utils/assignedLeadScope";
import { mayOpenRecord } from "./services/recordsForViewer";
import { rowsInLeadScope } from "./storage/leadScope";
import { routeParam } from "./utils/routeParams";
import { getUserId, type AuthenticatedRequest } from "./types/request";
import { taskRunsAsSeenBy } from "./storage/agentWorkflowsRepo";

/**
 * The inbox list page: `limit` 1–100 (default 50), `offset` ≥ 0 (default 0).
 * A missing, zero or unparseable limit used to reach storage as a falsy
 * value, which storage reads as "no limit".
 */
function inboxPage(rawLimit: unknown, rawOffset: unknown): { limit: number; offset: number } {
  const limit = Number.parseInt(String(rawLimit ?? ""), 10);
  const offset = Number.parseInt(String(rawOffset ?? ""), 10);
  return {
    limit: Number.isFinite(limit) && limit >= 1 ? Math.min(100, limit) : 50,
    offset: Number.isFinite(offset) && offset > 0 ? offset : 0,
  };
}

export function registerCommunicationRoutes(app: Express): void {
  const api = app;

  // EMAIL SENDER IDENTITIES
  // ============================================

  // GET /api/email-identities - Get all email sender identities for org
  api.get("/api/email-identities", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const identities = await storage.getEmailSenderIdentities(org.id);
      res.json(identities);
    } catch (error: any) {
      logger.error("Get email identities error", error instanceof Error ? error : undefined);
      Errors.internal(res, error instanceof Error ? error : new Error(error.message || "Failed to fetch email identities"));
    }
  });

  // POST /api/email-identities - Create new email sender identity
  api.post("/api/email-identities", isAuthenticated, getOrCreateOrg, requirePermission("canAccessSettings"), async (req, res) => {
    try {
      const org = req.organization;
      const user = req.user;
      const teamMember = await storage.getTeamMember(org.id, user?.id || user.id);

      const { type, fromEmail, fromName, replyToEmail, replyRoutingMode } = req.body;

      // For platform_alias type, auto-generate email if not provided
      let finalFromEmail = fromEmail;
      const memberName = teamMember?.displayName || 'User';
      if (type === 'platform_alias' && !fromEmail && teamMember) {
        const firstName = (memberName.split(' ')[0] || 'user').toLowerCase().replace(/[^a-z]/g, '');
        const lastName = (memberName.split(' ').slice(1).join('') || '').toLowerCase().replace(/[^a-z]/g, '');
        finalFromEmail = lastName ? `${firstName}.${lastName}@acreage.pro` : `${firstName}@acreage.pro`;
      }

      const identity = await storage.createEmailSenderIdentity({
        organizationId: org.id,
        teamMemberId: teamMember?.id,
        type,
        fromEmail: finalFromEmail,
        fromName: fromName || memberName || 'RangeMeridian',
        replyToEmail,
        replyRoutingMode: replyRoutingMode || 'in_app',
        status: type === 'platform_alias' ? 'verified' : 'pending',
        isDefault: false,
        isActive: true,
      });

      // If this is the first identity, make it default
      const allIdentities = await storage.getEmailSenderIdentities(org.id);
      if (allIdentities.length === 1) {
        await storage.setDefaultEmailSenderIdentity(org.id, identity.id);
      }

      try {
        await storage.createAuditLogEntry({
          organizationId: org.id,
          userId: (user?.id || user?.id)?.toString() || null,
          action: "create",
          entityType: "email_identity",
          entityId: identity.id,
          changes: { after: { type, fromEmail: finalFromEmail, fromName }, fields: ["type", "fromEmail", "fromName", "replyToEmail", "replyRoutingMode"] },
          ipAddress: req.ip || null,
          userAgent: req.headers["user-agent"] || null,
          metadata: {},
        });
      } catch (e) { /* non-fatal */ }

      res.status(201).json(identity);
    } catch (error: any) {
      logger.error("Create email identity error", error instanceof Error ? error : undefined);
      Errors.internal(res, error instanceof Error ? error : new Error(error.message || "Failed to create email identity"));
    }
  });

  // GET /api/email-identities/:id - Get single email sender identity
  api.get("/api/email-identities/:id", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const id = parseInt(routeParam(req.params.id));
      const identity = await storage.getEmailSenderIdentity(org.id, id);
      // Task #2: IDOR prevention — verify resource belongs to requesting org
      if (!identity || identity.organizationId !== org.id) {
        return Errors.notFound(res, "Email identity");
      }
      res.json(identity);
    } catch (error: any) {
      logger.error("Get email identity error", error instanceof Error ? error : undefined);
      Errors.internal(res, error instanceof Error ? error : new Error(error.message || "Failed to fetch email identity"));
    }
  });

  // PATCH /api/email-identities/:id - Update email sender identity
  api.patch("/api/email-identities/:id", isAuthenticated, getOrCreateOrg, requirePermission("canAccessSettings"), async (req, res) => {
    try {
      const org = req.organization;
      const id = parseInt(routeParam(req.params.id));
      // Task #2: IDOR prevention — verify resource belongs to requesting org
      const existing = await storage.getEmailSenderIdentity(org.id, id);
      if (!existing || existing.organizationId !== org.id) {
        return Errors.notFound(res, "Email identity");
      }
      const { fromName, replyToEmail, replyRoutingMode, isActive } = req.body;

      const identity = await storage.updateEmailSenderIdentity(id, {
        fromName,
        replyToEmail,
        replyRoutingMode,
        isActive,
      }, org.id);

      try {
        const user = req.user;
        await storage.createAuditLogEntry({
          organizationId: org.id,
          userId: (user?.id || user?.id)?.toString() || null,
          action: "update",
          entityType: "email_identity",
          entityId: id,
          changes: { after: { fromName, replyToEmail, replyRoutingMode, isActive }, fields: Object.keys(req.body) },
          ipAddress: req.ip || null,
          userAgent: req.headers["user-agent"] || null,
          metadata: {},
        });
      } catch (e) { /* non-fatal */ }

      res.json(identity);
    } catch (error: any) {
      logger.error("Update email identity error", error instanceof Error ? error : undefined);
      Errors.internal(res, error instanceof Error ? error : new Error(error.message || "Failed to update email identity"));
    }
  });

  // POST /api/email-identities/:id/set-default - Set identity as default
  api.post("/api/email-identities/:id/set-default", isAuthenticated, getOrCreateOrg, requirePermission("canAccessSettings"), async (req, res) => {
    try {
      const org = req.organization;
      const id = parseInt(routeParam(req.params.id));
      await storage.setDefaultEmailSenderIdentity(org.id, id);

      try {
        const user = req.user;
        await storage.createAuditLogEntry({
          organizationId: org.id,
          userId: (user?.id || user?.id)?.toString() || null,
          action: "update",
          entityType: "email_identity",
          entityId: id,
          changes: { after: { isDefault: true }, fields: ["isDefault"] },
          ipAddress: req.ip || null,
          userAgent: req.headers["user-agent"] || null,
          metadata: {},
        });
      } catch (e) { /* non-fatal */ }

      res.json({ success: true });
    } catch (error: any) {
      logger.error("Set default email identity error", error instanceof Error ? error : undefined);
      Errors.internal(res, error instanceof Error ? error : new Error(error.message || "Failed to set default email identity"));
    }
  });

  // DELETE /api/email-identities/:id - Delete email sender identity
  api.delete("/api/email-identities/:id", isAuthenticated, getOrCreateOrg, requirePermission("canAccessSettings"), async (req, res) => {
    try {
      const org = req.organization;
      const id = parseInt(routeParam(req.params.id));
      // Task #2: IDOR prevention — verify resource belongs to requesting org
      const existing = await storage.getEmailSenderIdentity(org.id, id);
      if (!existing || existing.organizationId !== org.id) {
        return Errors.notFound(res, "Email identity");
      }
      await storage.deleteEmailSenderIdentity(id, org.id);

      try {
        const user = req.user;
        await storage.createAuditLogEntry({
          organizationId: org.id,
          userId: (user?.id || user?.id)?.toString() || null,
          action: "delete",
          entityType: "email_identity",
          entityId: id,
          changes: { before: { id }, fields: ["deleted"] },
          ipAddress: req.ip || null,
          userAgent: req.headers["user-agent"] || null,
          metadata: {},
        });
      } catch (e) { /* non-fatal */ }

      res.json({ success: true });
    } catch (error: any) {
      logger.error("Delete email identity error", error instanceof Error ? error : undefined);
      Errors.internal(res, error instanceof Error ? error : new Error(error.message || "Failed to delete email identity"));
    }
  });

  // ============================================
  // MAIL SENDER IDENTITIES (Direct Mail)
  // ============================================

  // GET /api/mail-identities - Get all mail sender identities for org
  api.get("/api/mail-identities", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const identities = await storage.getMailSenderIdentities(org.id);
      res.json(identities);
    } catch (error: any) {
      logger.error("Get mail identities error", error instanceof Error ? error : undefined);
      Errors.internal(res, error instanceof Error ? error : new Error(error.message || "Failed to fetch mail identities"));
    }
  });

  // POST /api/mail-identities - Create new mail sender identity
  api.post("/api/mail-identities", isAuthenticated, getOrCreateOrg, requirePermission("canAccessSettings"), async (req, res) => {
    try {
      const org = req.organization;
      const parsed = insertMailSenderIdentitySchema.parse({
        ...req.body,
        organizationId: org.id,
      });
      const identity = await storage.createMailSenderIdentity(parsed);

      try {
        const user = req.user;
        await storage.createAuditLogEntry({
          organizationId: org.id,
          userId: (user?.id || user?.id)?.toString() || null,
          action: "create",
          entityType: "mail_identity",
          entityId: identity.id,
          changes: { after: parsed, fields: Object.keys(parsed) },
          ipAddress: req.ip || null,
          userAgent: req.headers["user-agent"] || null,
          metadata: {},
        });
      } catch (e) { /* non-fatal */ }

      res.status(201).json(identity);
    } catch (error: any) {
      logger.error("Create mail identity error", error instanceof Error ? error : undefined);
      Errors.internal(res, error instanceof Error ? error : new Error(error.message || "Failed to create mail identity"));
    }
  });

  // GET /api/mail-identities/:id - Get single identity
  api.get("/api/mail-identities/:id", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const id = parseInt(routeParam(req.params.id));
      const identity = await storage.getMailSenderIdentity(org.id, id);
      // Task #2: IDOR prevention — verify resource belongs to requesting org
      if (!identity || identity.organizationId !== org.id) {
        return Errors.notFound(res, "Mail identity");
      }
      res.json(identity);
    } catch (error: any) {
      logger.error("Get mail identity error", error instanceof Error ? error : undefined);
      Errors.internal(res, error instanceof Error ? error : new Error(error.message || "Failed to fetch mail identity"));
    }
  });

  // PATCH /api/mail-identities/:id - Update identity
  api.patch("/api/mail-identities/:id", isAuthenticated, getOrCreateOrg, requirePermission("canAccessSettings"), async (req, res) => {
    try {
      const org = req.organization;
      const id = parseInt(routeParam(req.params.id));
      // Task #2: IDOR prevention — verify resource belongs to requesting org
      const existing = await storage.getMailSenderIdentity(org.id, id);
      if (!existing || existing.organizationId !== org.id) {
        return Errors.notFound(res, "Mail identity");
      }
      // Only the address itself, the nickname and the default / active ticks:
      // whether it is verified is decided by the check, never sent in.
      const parsed = editMailSenderIdentitySchema.safeParse(req.body);
      if (!parsed.success) return Errors.validationFailed(res, parsed.error.issues);
      const identity = await storage.updateMailSenderIdentity(id, parsed.data, org.id);

      try {
        const user = req.user;
        await storage.createAuditLogEntry({
          organizationId: org.id,
          userId: (user?.id || user?.id)?.toString() || null,
          action: "update",
          entityType: "mail_identity",
          entityId: id,
          changes: { after: parsed.data, fields: Object.keys(parsed.data) },
          ipAddress: req.ip || null,
          userAgent: req.headers["user-agent"] || null,
          metadata: {},
        });
      } catch (e) { /* non-fatal */ }

      res.json(identity);
    } catch (error: any) {
      logger.error("Update mail identity error", error instanceof Error ? error : undefined);
      Errors.internal(res, error instanceof Error ? error : new Error(error.message || "Failed to update mail identity"));
    }
  });

  // POST /api/mail-identities/:id/set-default - Set as default
  api.post("/api/mail-identities/:id/set-default", isAuthenticated, getOrCreateOrg, requirePermission("canAccessSettings"), async (req, res) => {
    try {
      const org = req.organization;
      const id = parseInt(routeParam(req.params.id));
      // Setting one clears the others first, so one that is gone must be refused before that.
      if (!(await storage.getMailSenderIdentity(org.id, id))) return Errors.notFound(res, "Mail identity");
      await storage.setDefaultMailSenderIdentity(org.id, id);

      try {
        const user = req.user;
        await storage.createAuditLogEntry({
          organizationId: org.id,
          userId: (user?.id || user?.id)?.toString() || null,
          action: "update",
          entityType: "mail_identity",
          entityId: id,
          changes: { after: { isDefault: true }, fields: ["isDefault"] },
          ipAddress: req.ip || null,
          userAgent: req.headers["user-agent"] || null,
          metadata: {},
        });
      } catch (e) { /* non-fatal */ }

      res.json({ success: true });
    } catch (error: any) {
      logger.error("Set default mail identity error", error instanceof Error ? error : undefined);
      Errors.internal(res, error instanceof Error ? error : new Error(error.message || "Failed to set default mail identity"));
    }
  });

  // DELETE /api/mail-identities/:id - Delete identity
  api.delete("/api/mail-identities/:id", isAuthenticated, getOrCreateOrg, requirePermission("canAccessSettings"), async (req, res) => {
    try {
      const org = req.organization;
      const id = parseInt(routeParam(req.params.id));
      // Task #2: IDOR prevention — verify resource belongs to requesting org
      const existing = await storage.getMailSenderIdentity(org.id, id);
      if (!existing || existing.organizationId !== org.id) {
        return Errors.notFound(res, "Mail identity");
      }
      await storage.deleteMailSenderIdentity(id, org.id);

      try {
        const user = req.user;
        await storage.createAuditLogEntry({
          organizationId: org.id,
          userId: (user?.id || user?.id)?.toString() || null,
          action: "delete",
          entityType: "mail_identity",
          entityId: id,
          changes: { before: { id }, fields: ["deleted"] },
          ipAddress: req.ip || null,
          userAgent: req.headers["user-agent"] || null,
          metadata: {},
        });
      } catch (e) { /* non-fatal */ }

      res.json({ success: true });
    } catch (error: any) {
      logger.error("Delete mail identity error", error instanceof Error ? error : undefined);
      Errors.internal(res, error instanceof Error ? error : new Error(error.message || "Failed to delete mail identity"));
    }
  });

  // POST /api/mail-identities/:id/verify - Trigger Lob address verification
  api.post("/api/mail-identities/:id/verify", isAuthenticated, getOrCreateOrg, requirePermission("canAccessSettings"), async (req, res) => {
    try {
      const org = req.organization;
      const id = parseInt(routeParam(req.params.id));
      const identity = await storage.getMailSenderIdentity(org.id, id);
      // Task #2: IDOR prevention — verify resource belongs to requesting org
      if (!identity || identity.organizationId !== org.id) {
        return Errors.notFound(res, "Mail identity");
      }

      const { recordReturnAddressCheck } = await import("./services/mail/returnAddress");
      await recordReturnAddressCheck(org.id, identity, { status: "pending_verification" });
      
      // Call Lob address verification
      const { verifyAddress } = await import("./services/directMailService");
      const verificationResult = await verifyAddress({
        line1: identity.addressLine1,
        line2: identity.addressLine2 || undefined,
        city: identity.city,
        state: identity.state,
        zip: identity.zipCode,
        // The org's own return address: the one-off check stays free on
        // RangeMeridian's account (founder decision 2026-10-18).
      }, org.id, { purpose: "sender_identity" });
      
      let updated;
      if (verificationResult.isValid) {
        updated = await recordReturnAddressCheck(org.id, identity, {
          status: "verified",
          verifiedAt: clock.now(),
          lobAddressId: verificationResult.details.lobAddressId || null,
          verificationDetails: {
            deliverability: verificationResult.deliverability,
            deliverabilityAnalysis: verificationResult.details.deliverabilityAnalysis,
            components: verificationResult.details.components,
          },
        });
      } else {
        updated = await recordReturnAddressCheck(org.id, identity, {
          status: "failed",
          verifiedAt: null,
          lobAddressId: null,
          verificationDetails: {
            deliverability: verificationResult.deliverability,
            deliverabilityAnalysis: verificationResult.details.deliverabilityAnalysis,
            components: verificationResult.details.components,
            errorMessage: verificationResult.errorMessage || "Address verification failed",
          },
        });
      }
      if (!updated) {
        return Errors.conflict(res, "This address was changed while it was being checked. Verify it again.");
      }

      res.json(updated);
    } catch (error: any) {
      logger.error("Verify mail identity error", error instanceof Error ? error : undefined);
      Errors.internal(res, error instanceof Error ? error : new Error(error.message || "Failed to trigger verification"));
    }
  });

  // ============================================
  // MAILING ORDERS (Direct Mail)
  // ============================================

  // GET /api/mailing-orders - Get all mailing orders for org
  api.get("/api/mailing-orders", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const filters: { campaignId?: number; status?: string } = {};
      if (req.query.campaignId) {
        filters.campaignId = parseInt(req.query.campaignId as string);
      }
      if (req.query.status) {
        filters.status = req.query.status as string;
      }
      const orders = await storage.getMailingOrders(org.id, filters);
      res.json(orders);
    } catch (error: any) {
      logger.error("Get mailing orders error", error instanceof Error ? error : undefined);
      Errors.internal(res, error instanceof Error ? error : new Error(error.message || "Failed to fetch mailing orders"));
    }
  });

  // GET /api/mailing-orders/:id - Get single order with pieces
  api.get("/api/mailing-orders/:id", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const id = parseInt(routeParam(req.params.id));
      const order = await storage.getMailingOrder(org.id, id);
      // Task #2: IDOR prevention — verify resource belongs to requesting org
      if (!order || order.organizationId !== org.id) {
        return Errors.notFound(res, "Mailing order");
      }
      res.json(order);
    } catch (error: any) {
      logger.error("Get mailing order error", error instanceof Error ? error : undefined);
      Errors.internal(res, error instanceof Error ? error : new Error(error.message || "Failed to fetch mailing order"));
    }
  });

  // POST /api/mailing-orders - Create new mailing order
  api.post("/api/mailing-orders", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const parsed = insertMailingOrderSchema.parse({
        ...req.body,
        organizationId: org.id,
      });
      const order = await storage.createMailingOrder(parsed);

      try {
        const user = req.user;
        await storage.createAuditLogEntry({
          organizationId: org.id,
          userId: (user?.id || user?.id)?.toString() || null,
          action: "create",
          entityType: "mailing_order",
          entityId: order.id,
          changes: { after: parsed, fields: Object.keys(parsed) },
          ipAddress: req.ip || null,
          userAgent: req.headers["user-agent"] || null,
          metadata: {},
        });
      } catch (e) { /* non-fatal */ }

      res.status(201).json(order);
    } catch (error: any) {
      logger.error("Create mailing order error", error instanceof Error ? error : undefined);
      Errors.internal(res, error instanceof Error ? error : new Error(error.message || "Failed to create mailing order"));
    }
  });

  // PATCH /api/mailing-orders/:id - Update order
  api.patch("/api/mailing-orders/:id", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const id = parseInt(routeParam(req.params.id));
      // Task #2: IDOR prevention — verify resource belongs to requesting org
      const existing = await storage.getMailingOrder(org.id, id);
      if (!existing || existing.organizationId !== org.id) {
        return Errors.notFound(res, "Mailing order");
      }
      const order = await storage.updateMailingOrder(id, omitProtectedFields(req.body), org.id);

      try {
        const user = req.user;
        await storage.createAuditLogEntry({
          organizationId: org.id,
          userId: (user?.id || user?.id)?.toString() || null,
          action: "update",
          entityType: "mailing_order",
          entityId: id,
          changes: { after: req.body, fields: Object.keys(req.body) },
          ipAddress: req.ip || null,
          userAgent: req.headers["user-agent"] || null,
          metadata: {},
        });
      } catch (e) { /* non-fatal */ }

      res.json(order);
    } catch (error: any) {
      logger.error("Update mailing order error", error instanceof Error ? error : undefined);
      Errors.internal(res, error instanceof Error ? error : new Error(error.message || "Failed to update mailing order"));
    }
  });

  // GET /api/mailing-orders/:id/pieces - Get all pieces for an order
  api.get("/api/mailing-orders/:id/pieces", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const orderId = parseInt(routeParam(req.params.id));
      // Task #2: IDOR prevention — verify order belongs to requesting org
      const order = await storage.getMailingOrder(org.id, orderId);
      if (!order || order.organizationId !== org.id) {
        return Errors.notFound(res, "Mailing order");
      }
      const pieces = await rowsInLeadScope(org.id, await assignedLeadScopeForRequest(req), await storage.getMailingOrderPieces(org.id, orderId), (p) => p.leadId);
      res.json(pieces);
    } catch (error: any) {
      logger.error("Get mailing order pieces error", error instanceof Error ? error : undefined);
      Errors.internal(res, error instanceof Error ? error : new Error(error.message || "Failed to fetch mailing order pieces"));
    }
  });

  // ============================================
  // INBOX MESSAGES
  // ============================================

  // GET /api/inbox - Get inbox messages
  api.get("/api/inbox", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const isRead = req.query.isRead !== undefined ? req.query.isRead === 'true' : undefined;
      const isArchived = req.query.isArchived !== undefined ? req.query.isArchived === 'true' : undefined;
      const isStarred = req.query.isStarred !== undefined ? req.query.isStarred === 'true' : undefined;
      const { limit, offset } = inboxPage(req.query.limit, req.query.offset);

      // Every filter, starred included, is applied in SQL before the limit.
      const messages = await storage.getInboxMessages(org.id, { isRead, isArchived, isStarred, limit, offset, leadScope: await assignedLeadScopeForRequest(req) });

      res.json(messages);
    } catch (error: any) {
      logger.error("Get inbox messages error", error instanceof Error ? error : undefined);
      Errors.internal(res, error instanceof Error ? error : new Error(error.message || "Failed to fetch inbox messages"));
    }
  });

  // GET /api/inbox/unified — the Inbox page's single-round-trip aggregate:
  // email messages + SMS conversations together (the client previously
  // fired two parallel list queries and merged them in JS). `channel`
  // mirrors the page's channel filter so a filtered view doesn't pay for
  // the other channel's fetch. Registered before /api/inbox/:id so the
  // param route can't swallow "unified".
  api.get("/api/inbox/unified", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const channel = typeof req.query.channel === "string" ? req.query.channel : "all";
      const wantEmail = channel === "all" || channel === "email";
      const isRead = req.query.isRead !== undefined ? req.query.isRead === 'true' : undefined;
      const isArchived = req.query.isArchived !== undefined ? req.query.isArchived === 'true' : undefined;
      const isStarred = req.query.isStarred !== undefined ? req.query.isStarred === 'true' : undefined;
      // Read, starred and archived are states of an email; a text conversation
      // has none, so with all channels those views hold no texts.
      const asksEmailState = isRead !== undefined || isStarred !== undefined || isArchived === true;
      const wantSms = channel === "sms" || (channel === "all" && !asksEmailState);
      const { limit, offset } = inboxPage(req.query.limit, req.query.offset);
      const leadScope = await assignedLeadScopeForRequest(req);
      const emailFilter = { isRead, isArchived, isStarred, leadScope };

      // Every filter, starred included, is applied in SQL before the limit;
      // `emailTotal` counts the matching emails over the whole mailbox, so the
      // page can say when it shows only the newest of them.
      const [emails, emailTotal, smsConversations] = await Promise.all([
        wantEmail ? storage.getInboxMessages(org.id, { ...emailFilter, limit, offset }) : Promise.resolve([]),
        wantEmail ? storage.countInboxMessages(org.id, emailFilter) : Promise.resolve(0),
        wantSms ? storage.getConversations(org.id, { channel: "sms" }).then((all) => rowsInLeadScope(org.id, leadScope, all, (c) => c.leadId)) : Promise.resolve([]),
      ]);

      res.json({ emails, emailTotal, smsConversations, generatedAt: clock.now().toISOString() });
    } catch (error: any) {
      logger.error("Get unified inbox error", error instanceof Error ? error : undefined);
      Errors.internal(res, error instanceof Error ? error : new Error(error.message || "Failed to fetch unified inbox"));
    }
  });

  // GET /api/inbox/unread-count - Get unread count
  api.get("/api/inbox/unread-count", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const count = await storage.getUnreadInboxCount(org.id, await assignedLeadScopeForRequest(req));
      res.json({ count });
    } catch (error: any) {
      logger.error("Get unread count error", error instanceof Error ? error : undefined);
      Errors.internal(res, error instanceof Error ? error : new Error(error.message || "Failed to fetch unread count"));
    }
  });

  // GET /api/inbox/:id - Get single inbox message
  api.get("/api/inbox/:id", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const id = parseInt(routeParam(req.params.id));
      if (Number.isNaN(id)) {
        return Errors.notFound(res, "Message");
      }
      const message = await storage.getInboxMessage(org.id, id, await assignedLeadScopeForRequest(req));
      // Task #2: IDOR prevention — verify resource belongs to requesting org
      if (!message || message.organizationId !== org.id) {
        return Errors.notFound(res, "Message");
      }
      res.json(message);
    } catch (error: any) {
      logger.error("Get inbox message error", error instanceof Error ? error : undefined);
      Errors.internal(res, error instanceof Error ? error : new Error(error.message || "Failed to fetch message"));
    }
  });

  // POST /api/inbox/:id/read - Mark message as read
  api.post("/api/inbox/:id/read", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const id = parseInt(routeParam(req.params.id));
      const existing = await storage.getInboxMessage(org.id, id, await assignedLeadScopeForRequest(req));
      if (!existing || existing.organizationId !== org.id) {
        return Errors.notFound(res, "Message");
      }
      const user = req.user;
      const userId = user?.id || user.id;
      const message = await storage.markInboxMessageRead(id, userId, org.id);
      res.json(message);
    } catch (error: any) {
      logger.error("Mark message read error", error instanceof Error ? error : undefined);
      Errors.internal(res, error instanceof Error ? error : new Error(error.message || "Failed to mark message as read"));
    }
  });

  // POST /api/inbox/:id/unread - Mark message as unread
  api.post("/api/inbox/:id/unread", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const id = parseInt(routeParam(req.params.id));
      const existing = await storage.getInboxMessage(org.id, id, await assignedLeadScopeForRequest(req));
      if (!existing || existing.organizationId !== org.id) {
        return Errors.notFound(res, "Message");
      }
      const message = await storage.markInboxMessageUnread(id, org.id);
      res.json(message);
    } catch (error: any) {
      logger.error("Mark message unread error", error instanceof Error ? error : undefined);
      Errors.internal(res, error instanceof Error ? error : new Error(error.message || "Failed to mark message as unread"));
    }
  });

  // POST /api/inbox/:id/star - Toggle star
  api.post("/api/inbox/:id/star", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const id = parseInt(routeParam(req.params.id));
      const currentMessage = await storage.getInboxMessage(org.id, id, await assignedLeadScopeForRequest(req));
      // Task #2: IDOR prevention — verify resource belongs to requesting org
      if (!currentMessage || currentMessage.organizationId !== org.id) {
        return Errors.notFound(res, "Message");
      }
      const message = await storage.starInboxMessage(id, !currentMessage.isStarred, org.id);
      res.json(message);
    } catch (error: any) {
      logger.error("Toggle star error", error instanceof Error ? error : undefined);
      Errors.internal(res, error instanceof Error ? error : new Error(error.message || "Failed to toggle star"));
    }
  });

  // POST /api/inbox/:id/unarchive - Bring an archived message back to the inbox
  api.post("/api/inbox/:id/unarchive", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const id = parseInt(routeParam(req.params.id));
      if (Number.isNaN(id)) return Errors.notFound(res, "Message");
      const existing = await storage.getInboxMessage(org.id, id, await assignedLeadScopeForRequest(req));
      if (!existing || existing.organizationId !== org.id) {
        return Errors.notFound(res, "Message");
      }
      const message = await storage.archiveInboxMessage(id, org.id, false);
      res.json(message);
    } catch (error) {
      logger.error("Restore archived message error", error instanceof Error ? error : undefined);
      Errors.internal(res, error);
    }
  });

  // POST /api/inbox/:id/archive - Archive message
  api.post("/api/inbox/:id/archive", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const id = parseInt(routeParam(req.params.id));
      const existing = await storage.getInboxMessage(org.id, id, await assignedLeadScopeForRequest(req));
      if (!existing || existing.organizationId !== org.id) {
        return Errors.notFound(res, "Message");
      }
      const message = await storage.archiveInboxMessage(id, org.id);
      res.json(message);
    } catch (error: any) {
      logger.error("Archive message error", error instanceof Error ? error : undefined);
      Errors.internal(res, error instanceof Error ? error : new Error(error.message || "Failed to archive message"));
    }
  });

  // POST /api/send-email - Send email reply
  api.post("/api/send-email", isAuthenticated, getOrCreateOrg, attachPermissionContext(), async (req: AuthenticatedRequest, res) => {
    try {
      const org = req.organization;
      const { to, subject, html, text, leadId } = req.body;

      if (!to || !subject || (!html && !text)) {
        return Errors.badRequest(res, "Missing required fields: to, subject, and html or text");
      }
      // One per reply the person wrote: pressing Send again after a lost answer carries the same one.
      const sendKey = req.get("Idempotency-Key");
      if (sendKey !== undefined && !/^[\w-]{8,100}$/.test(sendKey)) return Errors.badRequest(res, "Idempotency-Key must be 8 to 100 letters, numbers, dashes or underscores");
      // Someone limited to their assigned leads may not write to another lead by typing the address.
      if (!(await mayOpenRecord(org.id, await leadViewerForRequest(req), { to }))) return Errors.notFound(res, "Lead");

      // A reply to a lead carries that lead's reply-to address, so the lead's
      // next answer comes back to the lead and not to a mailbox RangeMeridian never sees.
      let replyTo: string | undefined = req.body.replyTo;
      const isLeadReply = leadId !== undefined && leadId !== null;
      if (isLeadReply) {
        if (!Number.isInteger(leadId) || leadId <= 0) return Errors.badRequest(res, "leadId must be a lead's number");
        // Only who it is assigned to: nothing about the person is read here.
        const [lead] = await db.select({ assignedTo: leads.assignedTo }).from(leads)
          .where(and(eq(leads.id, leadId), eq(leads.organizationId, org.id), isNull(leads.deletedAt))).limit(1);
        if (!lead) return Errors.notFound(res, "Lead");
        if (assertAssignedLeadWritable(req, res, lead)) return;
        const { leadReplyToAddress } = await import("./services/leadReplyTo");
        replyTo = await leadReplyToAddress(leadId, org.id);
      }

      const { emailService } = await import("./services/emailService");
      const result = await emailService.sendEmail({
        to,
        subject,
        html: html || plainTextToHtml(String(text)),
        text,
        replyTo,
        organizationId: org.id,
        // Deal mail: a user-composed email to an external recipient — org
        // identity required; the 4xx below tells them to connect their email.
        purpose: 'counterparty',
        idempotencyKey: sendKey && `inbox_reply:${sendKey}`,
      });

      if (result.success) {
        if (isLeadReply && replyTo) {
          try {
            const { storeOutboundEmail } = await import("./services/inboundEmailService");
            await storeOutboundEmail({
              organizationId: org.id,
              leadId,
              fromEmail: replyTo,
              toEmail: to,
              subject,
              bodyText: text,
              bodyHtml: html,
              messageId: result.messageId,
            });
          } catch (err) {
            // The email has gone out. Answering "not sent" would send it twice.
            logger.error("[send-email] sent, but not stored on the lead's thread", err instanceof Error ? err : undefined, { metadata: { organizationId: org.id, leadId } });
          }
        }
        // One email, one line in the history, however many times Send was pressed.
        if (!result.replayed) try {
          const user = req.user;
          await storage.createAuditLogEntry({
            organizationId: org.id,
            userId: (user?.id || user?.id)?.toString() || null,
            action: "create",
            entityType: "email_send",
            entityId: org.id,
            changes: { after: { to, subject, messageId: result.messageId }, fields: ["to", "subject"] },
            ipAddress: req.ip || null,
            userAgent: req.headers["user-agent"] || null,
            metadata: {},
          });
        } catch (e) { /* non-fatal */ }

        res.json({ success: true, messageId: result.messageId });
      } else if (result.mayHaveBeenSent) {
        Errors.conflict(res, "This reply may already have gone out, so it wasn't sent again.", { reason: "may_have_been_sent" });
      } else {
        // The reason is the sender's to act on (usually: connect your email).
        Errors.unprocessable(res, result.error || "The email could not be sent.");
      }
    } catch (error: any) {
      logger.error("Send email error", error instanceof Error ? error : undefined);
      Errors.internal(res, error instanceof Error ? error : new Error(error.message || "Failed to send email"));
    }
  });

  // ============================================
  // ACTIVITY FEED (Phase 8.3)
  // ============================================

  // GET /api/activity-feed - Get activity feed
  api.get("/api/activity-feed", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const entityType = req.query.entityType as string | undefined;
      const limit = Math.min(100, req.query.limit ? parseInt(req.query.limit as string) : 50);
      const offset = req.query.offset ? parseInt(req.query.offset as string) : 0;

      const activities = await activityForViewer(org.id, await leadViewerForRequest(req), { entityType, limit, offset });
      res.json(await withoutOthersTickets(req, activities));
    } catch (error: any) {
      logger.error("Get activity feed error", error instanceof Error ? error : undefined);
      Errors.internal(res, error instanceof Error ? error : new Error(error.message || "Failed to fetch activity feed"));
    }
  });

  // POST /api/activity-feed — Add a note/activity entry with @mention support (T57)
  api.post("/api/activity-feed", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const user = req.user;
      const userId = user?.id ?? user?.id ?? "";
      const { entityType, entityId, content, eventType = "note_added" } = req.body;

      if (!entityType || !entityId || !content) {
        return Errors.badRequest(res, "entityType, entityId, and content are required");
      }

      const event = await storage.createActivityEvent({
        organizationId: org.id,
        entityType,
        entityId: parseInt(entityId),
        eventType,
        description: content,
        userId,
        eventDate: clock.now(),
        metadata: { hasContent: true },
      });

      // Process @mentions asynchronously (non-blocking)
      if (content.includes("@")) {
        // `displayName` is not a user field, so this read undefined for every
        // author and mentions never named them; the `req.user as any` cast hid
        // it until 2026-09-28 (DEFECT-0063).
        const fullName = [user?.firstName, user?.lastName].filter(Boolean).join(" ");
        const authorName = fullName || user?.email?.split("@")[0] || "A team member";
        setImmediate(async () => {
          try {
            await processMentions(org.id, content, {
              entityType,
              entityId: parseInt(entityId),
              authorName,
              notePreview: content,
            });
          } catch (err) {
            logger.error("processMentions failed", err instanceof Error ? err : undefined);
          }
        });
      }

      res.status(201).json(event);
    } catch (error: any) {
      logger.error("Create activity event error", error instanceof Error ? error : undefined);
      Errors.internal(res, error instanceof Error ? error : new Error(error.message || "Failed to create activity event"));
    }
  });

  // ============================================
  // EXPORT ROUTES (Phase 7.3)
  // ============================================
  //
  // GET /api/export/{leads,properties,deals,notes} WERE DEFINED HERE and are
  // DELETED (2026-08-27). All four were unreachable: GET /api/export/:entityType
  // (server/routes-import-export.ts:441) registers earlier and whitelists exactly
  // ["leads","properties","deals","notes"], so it already serves all four.
  //
  // They were also strictly WORSE than the live handler, which alone honours
  // ?format=json, accepts the `type` filter, carries bulkExportLimiter, and writes
  // the GDPR Art. 30 DATA_EXPORT audit row. The dead ones always emitted CSV — so
  // client/src/pages/data-export.tsx offering JSON for properties only works
  // because the LIVE handler serves it. This is the reassuring case: production
  // has been serving the better implementation all along.
  //
  // /api/export/report WAS registered here and is DELETED (2026-08-28). It was
  // both shadowed (GET /api/export/:entityType matches /api/export/report first,
  // rejects "report" as an unknown entity, and 400s) AND a placeholder — the
  // handler only ever returned {"message":"PDF export is a premium feature…"}.
  // The only caller, the analytics "Export Report" button, now generates an
  // honest client-side CSV from the data already on the page
  // (client/src/components/analytics-content.tsx). There was no real export to
  // preserve. A true PDF report export can be built on reportPdfService.ts, which
  // needs an analytics generator and a mounted route it does not yet have.

  // ============================================
  // WORKFLOW AUTOMATION (Event-based Triggers)
  // ============================================

  // GET /api/workflows - List organization's workflows
  api.get("/api/workflows", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const workflows = await storage.getWorkflows(org.id);
      // Each card shows its latest run, so a run that ended with gaps reads
      // "Ran with gaps" rather than nothing (DEFECT-0258 (2), ruling (b)).
      const latest = await latestRunsByWorkflow(org.id);
      res.json(workflows.map((w) => ({ ...w, latestRun: latest.get(w.id) ?? null })));
    } catch (error: any) {
      logger.error("Get workflows error", error instanceof Error ? error : undefined);
      Errors.internal(res, error instanceof Error ? error : new Error(error.message || "Failed to fetch workflows"));
    }
  });

  // GET /api/workflows/trigger-types - What the workflow builder can offer:
  // trigger events, step types, and the Pax skills a step can really run.
  api.get("/api/workflows/trigger-types", isAuthenticated, async (req, res) => {
    try {
      const { workflowSkillOptions } = await import("./services/workflowSkills");
      res.json({
        triggers: WORKFLOW_TRIGGER_EVENTS,
        actions: WORKFLOW_ACTION_TYPES,
        skills: workflowSkillOptions(),
      });
    } catch (error) {
      Errors.internal(res, error instanceof Error ? error : new Error("Failed to read the workflow options"));
    }
  });

  // analytics — registered BEFORE /api/workflows/:id so the literal path wins (2026-07-11 route-order sweep).
  // GET /api/workflows/analytics - Workflow usage stats
  api.get("/api/workflows/analytics", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;

      // Total workflows and active/inactive counts
      const allWorkflows = await db
        .select({
          id: workflows.id,
          name: workflows.name,
          isActive: workflows.isActive,
          createdAt: workflows.createdAt,
          updatedAt: workflows.updatedAt,
        })
        .from(workflows)
        .where(eq(workflows.organizationId, org.id))
        .orderBy(desc(workflows.updatedAt));

      const totalWorkflows = allWorkflows.length;
      const activeCount = allWorkflows.filter(w => w.isActive).length;
      const inactiveCount = totalWorkflows - activeCount;

      // Recent workflow runs (last 50 across all workflows)
      const recentRuns = await db
        .select({
          id: workflowRuns.id,
          workflowId: workflowRuns.workflowId,
          status: workflowRuns.status,
          startedAt: workflowRuns.startedAt,
          completedAt: workflowRuns.completedAt,
          error: workflowRuns.error,
        })
        .from(workflowRuns)
        .innerJoin(workflows, eq(workflowRuns.workflowId, workflows.id))
        .where(eq(workflows.organizationId, org.id))
        .orderBy(desc(workflowRuns.startedAt))
        .limit(50);

      // Run counts per workflow. A run that completed with gaps is its own
      // bucket (DEFECT-0258 (2)): it is not a success, and it is not dropped
      // from every bucket but the total.
      const runsByWorkflow = new Map<number, Array<{ status: string }>>();
      for (const run of recentRuns) {
        const list = runsByWorkflow.get(run.workflowId) ?? [];
        list.push(run);
        runsByWorkflow.set(run.workflowId, list);
      }

      // Enrich workflows with run stats
      const workflowsWithStats = allWorkflows.map(w => {
        const t = tallyRunStatuses(runsByWorkflow.get(w.id) ?? []);
        return {
          ...w,
          runCount: t.total,
          successCount: t.succeeded,
          gappedCount: t.gapped,
          stoppedCount: t.stopped,
          failureCount: t.failed,
          successRate: t.total ? Math.round((t.succeeded / t.total) * 100) : null,
        };
      });

      // Most recently triggered (workflows that have runs, sorted by latest run)
      const workflowLastRun: Record<number, string | null> = {};
      for (const run of recentRuns) {
        if (!workflowLastRun[run.workflowId] && run.startedAt) {
          workflowLastRun[run.workflowId] = run.startedAt.toISOString();
        }
      }

      const mostRecentlyTriggered = workflowsWithStats
        .filter(w => workflowLastRun[w.id])
        .sort((a, b) => {
          const aTime = workflowLastRun[a.id] ? new Date(workflowLastRun[a.id]!).getTime() : 0;
          const bTime = workflowLastRun[b.id] ? new Date(workflowLastRun[b.id]!).getTime() : 0;
          return bTime - aTime;
        })
        .slice(0, 5)
        .map(w => ({ ...w, lastTriggeredAt: workflowLastRun[w.id] }));

      // Overall run statistics
      const overall = tallyRunStatuses(recentRuns);
      const totalRuns = overall.total;
      const successfulRuns = overall.succeeded;
      const gappedRuns = overall.gapped;
      const failedRuns = overall.failed;
      const stoppedRuns = overall.stopped;
      const overallSuccessRate = totalRuns > 0 ? Math.round((successfulRuns / totalRuns) * 100) : null;

      res.json({
        summary: {
          totalWorkflows,
          activeCount,
          inactiveCount,
          totalRuns,
          successfulRuns,
          gappedRuns,
          failedRuns,
          stoppedRuns,
          overallSuccessRate,
        },
        workflows: workflowsWithStats,
        mostRecentlyTriggered,
        generatedAt: clock.now().toISOString(),
      });
    } catch (error: any) {
      logger.error("Workflow analytics error", error instanceof Error ? error : undefined);
      Errors.internal(res, error instanceof Error ? error : new Error(error.message || "Failed to fetch workflow analytics"));
    }
  });

  // GET /api/workflows/:id - Get single workflow
  api.get("/api/workflows/:id", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const id = parseInt(routeParam(req.params.id));
      const workflow = await storage.getWorkflow(org.id, id);
      if (!workflow) {
        return Errors.notFound(res, "Workflow");
      }
      res.json(workflow);
    } catch (error: any) {
      logger.error("Get workflow error", error instanceof Error ? error : undefined);
      Errors.internal(res, error instanceof Error ? error : new Error(error.message || "Failed to fetch workflow"));
    }
  });

  // A workflow with a step that can send or spend (workflowCanSend) is the
  // same act as a campaign send, so only a role that may create a campaign
  // may create, edit, turn on, test-run, install or delete one. Workflows
  // that act only inside RangeMeridian (tasks, record updates, team notifications)
  // stay open to every role, and every role may turn a workflow OFF:
  // stopping a send is always allowed. The gate depends on the workflow's
  // steps, so it runs inside each handler rather than as route middleware.
  // Answers in requirePermission's shape; true when it answered.
  const refuseUnlessMaySend = async (req: AuthenticatedRequest, res: Response): Promise<boolean> => {
    const context = await getUserPermissionContext(req.user, req.organization);
    if (context?.permissions.canCreateCampaign) return false;
    sendError(
      res,
      403,
      "FORBIDDEN",
      "This workflow sends email or runs skills that act for the organization. Only an owner or admin can build, run or remove one; you can still turn it off.",
      { requiredPermission: "canCreateCampaign", userRole: context?.role ?? null },
    );
    return true;
  };

  // A scheduled task runs on a timer with no tap, and its `type` column decides
  // what it runs (server/services/task-runner.ts executeTask). A `workflow` task
  // executes a stored workflow's steps whether or not that workflow is turned
  // on, and an `agent_skill` task runs a registry skill. So scheduling either is
  // the same act as running it, and is guarded by the same rules:
  //   - agent_skill tasks are a founder instrument (customer autonomy clarity
  //     program, 2026-09-02, founder decision 7). Same 404 requireFounder gives,
  //     so the lane is not advertised by its refusal;
  //   - a workflow task whose workflow can send needs a role that may send. A
  //     task whose workflow cannot be found is presumed to send.
  // Both the `type` column and the legacy `taskType` body key are read: the
  // first version of the founder check read only `taskType`, which the runner
  // never looks at. Pausing and deleting a task stop sends, so stay open.
  // True when it answered.
  const refuseScheduledTaskUnlessAllowed = async (
    req: AuthenticatedRequest,
    res: Response,
    task: { type?: unknown; taskType?: unknown; config?: unknown },
  ): Promise<boolean> => {
    const kinds = [task.type, task.taskType];
    if (kinds.includes("agent_skill") && !req.isFounder) {
      Errors.notFound(res, "Route");
      return true;
    }
    if (kinds.includes("workflow")) {
      const workflowId = Number((task.config as { workflowId?: unknown } | null | undefined)?.workflowId);
      const workflow = Number.isInteger(workflowId) ? await storage.getWorkflow(req.organization.id, workflowId) : undefined;
      if ((!workflow || workflowCanSend(workflow.actions)) && (await refuseUnlessMaySend(req, res))) return true;
    }
    return false;
  };

  // POST /api/workflows - Create workflow
  api.post("/api/workflows", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      if (workflowCanSend(req.body?.actions) && (await refuseUnlessMaySend(req, res))) return;
      const parsed = insertWorkflowSchema.parse({
        ...req.body,
        organizationId: org.id,
      });
      const workflow = await storage.createWorkflow(parsed);

      try {
        const user = req.user;
        await storage.createAuditLogEntry({
          organizationId: org.id,
          userId: (user?.id || user?.id)?.toString() || null,
          action: "create",
          entityType: "workflow",
          entityId: workflow.id,
          changes: { after: parsed, fields: Object.keys(parsed) },
          ipAddress: req.ip || null,
          userAgent: req.headers["user-agent"] || null,
          metadata: {},
        });
      } catch (e) { /* non-fatal */ }

      res.status(201).json(workflow);
    } catch (error) {
      // A bad body is the caller's 400 (invalid_fields, with the issues); a
      // bad value or a broken constraint is a coded 400; anything else is a
      // logged 500. It used to be a 400 echoing whatever was thrown.
      logger.error("Create workflow error", error instanceof Error ? error : undefined);
      answerWriteFailure(res, error, "workflow");
    }
  });

  // PUT /api/workflows/:id - Update workflow
  api.put("/api/workflows/:id", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const id = parseInt(routeParam(req.params.id));
      const existing = await storage.getWorkflow(org.id, id);
      if (!existing) {
        return Errors.notFound(res, "Workflow");
      }
      // Either side sending is enough: editing a sending workflow changes
      // what it sends, and adding a send step makes a quiet one send.
      if ((workflowCanSend(existing.actions) || workflowCanSend(req.body?.actions)) && (await refuseUnlessMaySend(req, res))) return;
      const workflow = await storage.updateWorkflow(id, omitProtectedFields(req.body), org.id);

      try {
        const user = req.user;
        await storage.createAuditLogEntry({
          organizationId: org.id,
          userId: (user?.id || user?.id)?.toString() || null,
          action: "update",
          entityType: "workflow",
          entityId: id,
          changes: { before: existing, after: req.body, fields: Object.keys(req.body) },
          ipAddress: req.ip || null,
          userAgent: req.headers["user-agent"] || null,
          metadata: {},
        });
      } catch (e) { /* non-fatal */ }

      res.json(workflow);
    } catch (error) {
      logger.error("Update workflow error", error instanceof Error ? error : undefined);
      answerWriteFailure(res, error, "workflow");
    }
  });

  // DELETE /api/workflows/:id - Delete workflow
  api.delete("/api/workflows/:id", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const id = parseInt(routeParam(req.params.id));
      const existing = await storage.getWorkflow(org.id, id);
      if (!existing) {
        return Errors.notFound(res, "Workflow");
      }
      if (workflowCanSend(existing.actions) && (await refuseUnlessMaySend(req, res))) return;
      await storage.deleteWorkflow(id, org.id);

      try {
        const user = req.user;
        await storage.createAuditLogEntry({
          organizationId: org.id,
          userId: (user?.id || user?.id)?.toString() || null,
          action: "delete",
          entityType: "workflow",
          entityId: id,
          changes: { before: existing, fields: ["deleted"] },
          ipAddress: req.ip || null,
          userAgent: req.headers["user-agent"] || null,
          metadata: {},
        });
      } catch (e) { /* non-fatal */ }

      res.status(204).send();
    } catch (error: any) {
      logger.error("Delete workflow error", error instanceof Error ? error : undefined);
      Errors.internal(res, error instanceof Error ? error : new Error(error.message || "Failed to delete workflow"));
    }
  });

  // POST /api/workflows/:id/toggle - Enable/disable workflow
  api.post("/api/workflows/:id/toggle", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const id = parseInt(routeParam(req.params.id));
      const existing = await storage.getWorkflow(org.id, id);
      if (!existing) {
        return Errors.notFound(res, "Workflow");
      }
      const isActive = req.body.isActive !== undefined ? req.body.isActive : !existing.isActive;
      // Turning a sending workflow ON is a send; turning any workflow off is not.
      if (isActive !== false && workflowCanSend(existing.actions) && (await refuseUnlessMaySend(req, res))) return;
      const workflow = await storage.toggleWorkflow(org.id, id, isActive);

      try {
        const user = req.user;
        await storage.createAuditLogEntry({
          organizationId: org.id,
          userId: (user?.id || user?.id)?.toString() || null,
          action: "update",
          entityType: "workflow",
          entityId: id,
          changes: { before: { isActive: existing.isActive }, after: { isActive }, fields: ["isActive"] },
          ipAddress: req.ip || null,
          userAgent: req.headers["user-agent"] || null,
          metadata: {},
        });
      } catch (e) { /* non-fatal */ }

      res.json(workflow);
    } catch (error: any) {
      logger.error("Toggle workflow error", error instanceof Error ? error : undefined);
      Errors.internal(res, error instanceof Error ? error : new Error(error.message || "Failed to toggle workflow"));
    }
  });

  // GET /api/workflows/:id/runs - Get workflow run history
  api.get("/api/workflows/:id/runs", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const id = parseInt(routeParam(req.params.id));
      const existing = await storage.getWorkflow(org.id, id);
      if (!existing) {
        return Errors.notFound(res, "Workflow");
      }
      const limit = Math.min(100, req.query.limit ? parseInt(req.query.limit as string) : 50);
      const runs = await storage.getWorkflowRuns(org.id, id, limit);
      res.json(runs);
    } catch (error: any) {
      logger.error("Get workflow runs error", error instanceof Error ? error : undefined);
      Errors.internal(res, error instanceof Error ? error : new Error(error.message || "Failed to fetch workflow runs"));
    }
  });

  // POST /api/workflows/:id/test - Test run a workflow manually
  api.post("/api/workflows/:id/test", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const id = parseInt(routeParam(req.params.id));
      const workflow = await storage.getWorkflow(org.id, id);
      if (!workflow) {
        return Errors.notFound(res, "Workflow");
      }
      // A test run executes the steps for real.
      if (workflowCanSend(workflow.actions) && (await refuseUnlessMaySend(req, res))) return;
      const testData = req.body.testData || {};
      const run = await workflowEngine.testWorkflow(workflow, testData);
      res.json(run);
    } catch (error: any) {
      logger.error("Test workflow error", error instanceof Error ? error : undefined);
      Errors.internal(res, error instanceof Error ? error : new Error(error.message || "Failed to test workflow"));
    }
  });

  // GET /api/workflow-templates - List pre-built land-investing workflow templates
  api.get("/api/workflow-templates", isAuthenticated, async (req, res) => {
    res.json(LAND_INVESTING_WORKFLOW_TEMPLATES);
  });

  // POST /api/workflow-templates/:templateId/install - Install a template as a live workflow
  api.post("/api/workflow-templates/:templateId/install", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const templateId = routeParam(req.params.templateId);
      const template = LAND_INVESTING_WORKFLOW_TEMPLATES.find(t => t.id === templateId);
      if (!template) {
        return Errors.notFound(res, "Template");
      }
      // Installed live (isActive: true), so a sending template is a send.
      if (workflowCanSend(template.actions) && (await refuseUnlessMaySend(req, res))) return;
      const workflow = await storage.createWorkflow({
        organizationId: org.id,
        name: template.name,
        description: template.description,
        trigger: template.trigger as any,
        actions: template.actions as any,
        isActive: true,
      });

      try {
        const user = req.user;
        await storage.createAuditLogEntry({
          organizationId: org.id,
          userId: (user?.id || user?.id)?.toString() || null,
          action: "create",
          entityType: "workflow",
          entityId: workflow.id,
          changes: { after: { templateId, name: template.name }, fields: ["templateId", "name"] },
          ipAddress: req.ip || null,
          userAgent: req.headers["user-agent"] || null,
          metadata: { source: "template" },
        });
      } catch (e) { /* non-fatal */ }

      res.status(201).json(workflow);
    } catch (error) {
      logger.error("Install workflow template error", error instanceof Error ? error : undefined);
      answerWriteFailure(res, error, "workflow");
    }
  });


  // ============================================
  // SCHEDULED TASKS ROUTES
  // ============================================

  // GET /api/scheduled-tasks - List organization's scheduled tasks
  api.get("/api/scheduled-tasks", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const tasks = await storage.getScheduledTasks(org.id);
      res.json(tasks);
    } catch (error: any) {
      logger.error("Get scheduled tasks error", error instanceof Error ? error : undefined);
      Errors.internal(res, error instanceof Error ? error : new Error(error.message || "Failed to fetch scheduled tasks"));
    }
  });

  // GET /api/scheduled-tasks/:id - Get single scheduled task
  api.get("/api/scheduled-tasks/:id", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const id = parseInt(routeParam(req.params.id));
      const task = await storage.getScheduledTaskByOrg(org.id, id);
      if (!task) {
        return Errors.notFound(res, "Scheduled task");
      }
      res.json(task);
    } catch (error: any) {
      logger.error("Get scheduled task error", error instanceof Error ? error : undefined);
      Errors.internal(res, error instanceof Error ? error : new Error(error.message || "Failed to fetch scheduled task"));
    }
  });

  // GET /api/scheduled-tasks/:id/runs - Run history for one scheduled task
  // (K8-2 / FQ-3: reads the canonical scheduled_task_runs history — the
  // successor to pax_scheduled_task_runs, same shape as the Pax endpoint's)
  api.get("/api/scheduled-tasks/:id/runs", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const id = parseInt(routeParam(req.params.id));
      const task = await storage.getScheduledTaskByOrg(org.id, id);
      if (!task) {
        return Errors.notFound(res, "Scheduled task");
      }
      const rawLimit = parseInt(String(req.query.limit ?? "20"));
      const limit = Number.isFinite(rawLimit) ? Math.min(Math.max(rawLimit, 1), 100) : 20;
      const runs = await storage.getScheduledTaskRuns(id, org.id, limit);
      // A scheduled Pax prompt's answer is private to the person who set it up.
      res.json(taskRunsAsSeenBy(task, runs, getUserId(req)));
    } catch (error) {
      logger.error("Get scheduled task runs error", error instanceof Error ? error : undefined);
      Errors.internal(res, error instanceof Error ? error : new Error("Failed to fetch scheduled task runs"));
    }
  });

  // POST /api/scheduled-tasks - Create scheduled task
  api.post("/api/scheduled-tasks", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      // The customer's scheduled Pax prompts live at /api/ai/scheduled-tasks.
      // Only the three fields the gate reads, never the body whole.
      if (
        await refuseScheduledTaskUnlessAllowed(req, res, {
          type: req.body?.type,
          taskType: req.body?.taskType,
          config: req.body?.config,
        })
      )
        return;
      const { taskRunnerService, parseSchedule } = await import("./services/task-runner");

      const nextRunAt = req.body.nextRunAt ? new Date(req.body.nextRunAt) : parseSchedule(req.body.schedule);
      const task = await taskRunnerService.scheduleTask({
        ...omitServerOwnedFields(req.body),
        organizationId: org.id,
        nextRunAt,
      });

      try {
        const user = req.user;
        await storage.createAuditLogEntry({
          organizationId: org.id,
          userId: (user?.id || user?.id)?.toString() || null,
          action: "create",
          entityType: "scheduled_task",
          entityId: task.id,
          changes: { after: req.body, fields: Object.keys(req.body) },
          ipAddress: req.ip || null,
          userAgent: req.headers["user-agent"] || null,
          metadata: {},
        });
      } catch (e) { /* non-fatal */ }

      res.status(201).json(task);
    } catch (error: any) {
      logger.error("Create scheduled task error", error instanceof Error ? error : undefined);
      Errors.internal(res, error instanceof Error ? error : new Error(error.message || "Failed to create scheduled task"));
    }
  });

  // PUT /api/scheduled-tasks/:id - Update scheduled task
  api.put("/api/scheduled-tasks/:id", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const id = parseInt(routeParam(req.params.id));
      const existing = await storage.getScheduledTaskByOrg(org.id, id);
      if (!existing) {
        return Errors.notFound(res, "Scheduled task");
      }

      // Server-owned fields (id, tenant key, timestamps) are set by the
      // server, never the request.
      const updates = omitProtectedFields<Record<string, any>>(req.body);
      // Editing a task changes what or when it runs: both the task as it
      // stands and the task as edited must pass.
      if (await refuseScheduledTaskUnlessAllowed(req, res, existing)) return;
      if (
        await refuseScheduledTaskUnlessAllowed(req, res, {
          type: updates.type ?? existing.type,
          taskType: updates.taskType,
          config: updates.config ?? existing.config,
        })
      ) return;

      if (updates.schedule && updates.schedule !== existing.schedule) {
        const { parseSchedule } = await import("./services/task-runner");
        updates.nextRunAt = parseSchedule(updates.schedule);
      }

      const task = await storage.updateScheduledTask(id, updates, org.id);

      try {
        const user = req.user;
        await storage.createAuditLogEntry({
          organizationId: org.id,
          userId: (user?.id || user?.id)?.toString() || null,
          action: "update",
          entityType: "scheduled_task",
          entityId: id,
          changes: { before: existing, after: updates, fields: Object.keys(updates) },
          ipAddress: req.ip || null,
          userAgent: req.headers["user-agent"] || null,
          metadata: {},
        });
      } catch (e) { /* non-fatal */ }

      res.json(task);
    } catch (error: any) {
      logger.error("Update scheduled task error", error instanceof Error ? error : undefined);
      Errors.internal(res, error instanceof Error ? error : new Error(error.message || "Failed to update scheduled task"));
    }
  });

  // DELETE /api/scheduled-tasks/:id - Delete scheduled task
  api.delete("/api/scheduled-tasks/:id", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const id = parseInt(routeParam(req.params.id));
      const existing = await storage.getScheduledTaskByOrg(org.id, id);
      if (!existing) {
        return Errors.notFound(res, "Scheduled task");
      }
      // Also withdraws the task's still-pending asks (RW-P3 slice 1).
      await storage.deleteScheduledTask(id, org.id, { byUserId: req.user?.id ?? null });

      try {
        const user = req.user;
        await storage.createAuditLogEntry({
          organizationId: org.id,
          userId: (user?.id || user?.id)?.toString() || null,
          action: "delete",
          entityType: "scheduled_task",
          entityId: id,
          changes: { before: existing, fields: ["deleted"] },
          ipAddress: req.ip || null,
          userAgent: req.headers["user-agent"] || null,
          metadata: {},
        });
      } catch (e) { /* non-fatal */ }

      res.json({ success: true });
    } catch (error: any) {
      logger.error("Delete scheduled task error", error instanceof Error ? error : undefined);
      Errors.internal(res, error instanceof Error ? error : new Error(error.message || "Failed to delete scheduled task"));
    }
  });

  // POST /api/scheduled-tasks/:id/pause - Pause task
  api.post("/api/scheduled-tasks/:id/pause", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const id = parseInt(routeParam(req.params.id));
      const existing = await storage.getScheduledTaskByOrg(org.id, id);
      if (!existing) {
        return Errors.notFound(res, "Scheduled task");
      }
      const { taskRunnerService } = await import("./services/task-runner");
      const task = await taskRunnerService.pauseTask(org.id, id);
      res.json(task);
    } catch (error: any) {
      logger.error("Pause scheduled task error", error instanceof Error ? error : undefined);
      Errors.internal(res, error instanceof Error ? error : new Error(error.message || "Failed to pause scheduled task"));
    }
  });

  // POST /api/scheduled-tasks/:id/resume - Resume task
  api.post("/api/scheduled-tasks/:id/resume", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const id = parseInt(routeParam(req.params.id));
      const existing = await storage.getScheduledTaskByOrg(org.id, id);
      if (!existing) {
        return Errors.notFound(res, "Scheduled task");
      }
      // Re-arming or running a task runs what it runs.
      if (await refuseScheduledTaskUnlessAllowed(req, res, existing)) return;
      const { taskRunnerService } = await import("./services/task-runner");
      const task = await taskRunnerService.resumeTask(org.id, id);
      res.json(task);
    } catch (error: any) {
      logger.error("Resume scheduled task error", error instanceof Error ? error : undefined);
      Errors.internal(res, error instanceof Error ? error : new Error(error.message || "Failed to resume scheduled task"));
    }
  });

  // POST /api/scheduled-tasks/:id/run-now - Run task immediately
  api.post("/api/scheduled-tasks/:id/run-now", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const id = parseInt(routeParam(req.params.id));
      const existing = await storage.getScheduledTaskByOrg(org.id, id);
      if (!existing) {
        return Errors.notFound(res, "Scheduled task");
      }
      // Re-arming or running a task runs what it runs.
      if (await refuseScheduledTaskUnlessAllowed(req, res, existing)) return;
      const { taskRunnerService } = await import("./services/task-runner");
      const result = await taskRunnerService.runTask(id);
      res.json(result);
    } catch (error: any) {
      logger.error("Run scheduled task error", error instanceof Error ? error : undefined);
      Errors.internal(res, error instanceof Error ? error : new Error(error.message || "Failed to run scheduled task"));
    }
  });

  // ============================================

}
