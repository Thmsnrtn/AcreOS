import type { Express, Response, NextFunction } from "express";
import { withdrawnTargets, OCCUPIED_TARGET_STATUSES, MANUAL_POSTING } from "./services/listingWithdrawal";
import { offerabilityRefusal } from "./services/listability";
import { offerComplianceGate, sendComplianceRefusal } from "./services/wholesale/offerCompliance";
import { readPropertiesBySellerIds } from "./storage/wholeBookReads";
import type { AuthenticatedRequest } from "./types/request";
import { storage, db } from "./storage";
import { z } from "zod";
import { eq, and, desc, sql, lt } from "drizzle-orm";
import {
  insertTeamConversationSchema, insertTeamMessageSchema, insertTeamMemberPresenceSchema,
  teamConversations, teamMessages, teamMemberPresence, teamMembers, notifications,
  insertOfferLetterSchema, insertOfferTemplateSchema,
  insertPropertyListingSchema,
  properties, organizations,
  SUBSCRIPTION_TIERS, type SubscriptionTier,
} from "@shared/schema";
import { isAuthenticated } from "./auth";
import { getOrCreateOrg } from "./middleware/getOrCreateOrg";
import { idempotencyMiddleware } from "./middleware/idempotency";
import { Errors, sendError } from "./utils/errors";
import { logger } from "./utils/logger";
import { shouldSimulate, recordSimulatedAction } from "./utils/simulationMode";
import * as listingSyndication from "./services/listingSyndication";
import { inArray } from "drizzle-orm";
import { wsServer } from "./websocket";
import { linkedVisibleTo, mayOpenRecord } from "./services/recordsForViewer";
import { clock } from "./utils/clock";
import { effectiveTierFor } from "./services/effectiveTier";
import { routeParam } from "./utils/routeParams";
import { refuseRedeemableDeedSpend } from "./services/tax/landExit";
import { offerLetterQueueRefusal } from "@shared/outreach/offerLetterQueue";
import { leadViewerForRequest } from "./utils/assignedLeadScope";

export function registerTeamMessagingRoutes(app: Express): void {
  const api = app;

  // TEAM MESSAGING API
  // ============================================
  
  // Tier gating middleware for team messaging (requires 2+ seats)
  const requireMessagingTier = async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    const org = req.organization;
    if (!org) {
      return Errors.unauthorized(res);
    }

    const { checkTeamMessagingAccess } = await import("./services/usageLimits");
    const hasAccess = await checkTeamMessagingAccess(org.id);

    if (!hasAccess) {
      // After a trial or a downgrade the conversations an org already has stay
      // readable; only writing needs the seats.
      if (req.method === "GET") {
        const [existing] = await db
          .select({ id: teamConversations.id })
          .from(teamConversations)
          .where(eq(teamConversations.organizationId, org.id))
          .limit(1);
        if (existing) return next();
      }
      return Errors.forbidden(res, "Team messaging requires a plan with 2 or more seats. Upgrade to Pro or higher to access this feature.", { docsSlug: "feature-requires-team-plan" });
    }
    next();
  };

  // GET /api/team-messaging/conversations - List all conversations for the current user
  api.get("/api/team-messaging/conversations", isAuthenticated, getOrCreateOrg, requireMessagingTier, async (req, res) => {
    try {
      const org = req.organization;
      const user = req.user;
      const userId = user?.id || user.id;
      
      const conversations = await db
        .select()
        .from(teamConversations)
        .where(eq(teamConversations.organizationId, org.id))
        .orderBy(desc(teamConversations.lastMessageAt));
      
      // Filter to only conversations where user is a participant
      const userConversations = conversations.filter(conv => 
        conv.participantIds?.includes(userId)
      );
      
      res.json(userConversations);
    } catch (error) {
      logger.error("Get team conversations error", error);
      Errors.internal(res, error);
    }
  });

  // POST /api/team-messaging/conversations - Create a new conversation
  api.post("/api/team-messaging/conversations", isAuthenticated, getOrCreateOrg, requireMessagingTier, async (req, res) => {
    try {
      const org = req.organization;
      const user = req.user;
      const userId = user?.id || user.id;
      
      const createSchema = z.object({
        name: z.string().optional(),
        isDirect: z.boolean().default(true),
        participantIds: z.array(z.string()).min(1),
      });
      
      const parsed = createSchema.safeParse(req.body);
      if (!parsed.success) {
        return Errors.badRequest(res, "Invalid request body", parsed.error.issues);
      }
      
      const { name, isDirect, participantIds } = parsed.data;
      
      // Ensure creator is in participants
      const allParticipants = Array.from(new Set([userId, ...participantIds]));
      
      // For direct messages, check if a conversation already exists
      if (isDirect && allParticipants.length === 2) {
        const existing = await db
          .select()
          .from(teamConversations)
          .where(and(
            eq(teamConversations.organizationId, org.id),
            eq(teamConversations.isDirect, true)
          ));
        
        const existingConv = existing.find(conv => {
          const pIds = conv.participantIds || [];
          return pIds.length === 2 && 
            pIds.includes(allParticipants[0]) && 
            pIds.includes(allParticipants[1]);
        });
        
        if (existingConv) {
          return res.json(existingConv);
        }
      }
      
      const [conversation] = await db
        .insert(teamConversations)
        .values({
          organizationId: org.id,
          name: isDirect ? null : name,
          isDirect,
          createdBy: userId,
          participantIds: allParticipants,
          status: "active",
        })
        .returning();
      
      res.status(201).json(conversation);
    } catch (error) {
      logger.error("Create team conversation error", error);
      Errors.internal(res, error);
    }
  });

  // GET /api/team-messaging/conversations/:id/messages - Get messages (cursor-based pagination)
  api.get("/api/team-messaging/conversations/:id/messages", isAuthenticated, getOrCreateOrg, requireMessagingTier, async (req, res) => {
    try {
      const org = req.organization;
      const user = req.user;
      const userId = user?.id || user.id;
      const conversationId = parseInt(routeParam(req.params.id), 10);
      
      if (isNaN(conversationId)) {
        return Errors.badRequest(res, "Invalid conversation ID");
      }
      
      // Verify conversation exists and user is a participant
      const [conversation] = await db
        .select()
        .from(teamConversations)
        .where(and(
          eq(teamConversations.id, conversationId),
          eq(teamConversations.organizationId, org.id)
        ));
      
      if (!conversation) {
        return Errors.notFound(res, "Conversation");
      }
      
      if (!conversation.participantIds?.includes(userId)) {
        return Errors.forbidden(res, "Not a participant of this conversation");
      }
      
      // Parse pagination params
      const limit = Math.min(parseInt(req.query.limit as string) || 50, 100);
      const cursor = req.query.cursor ? parseInt(req.query.cursor as string, 10) : undefined;
      
      // Build query
      let query = db
        .select()
        .from(teamMessages)
        .where(
          cursor
            ? and(
                eq(teamMessages.conversationId, conversationId),
                eq(teamMessages.isDeleted, false),
                lt(teamMessages.id, cursor)
              )
            : and(
                eq(teamMessages.conversationId, conversationId),
                eq(teamMessages.isDeleted, false)
              )
        )
        .orderBy(desc(teamMessages.id))
        .limit(limit + 1);
      
      const messages = await query;
      
      // Check if there are more results
      const hasMore = messages.length > limit;
      if (hasMore) {
        messages.pop();
      }
      
      const nextCursor = hasMore && messages.length > 0 ? messages[messages.length - 1].id : null;
      
      res.json({
        messages,
        nextCursor,
        hasMore,
      });
    } catch (error) {
      logger.error("Get team messages error", error);
      Errors.internal(res, error);
    }
  });

  // POST /api/team-messaging/conversations/:id/messages - Send a message
  api.post("/api/team-messaging/conversations/:id/messages", isAuthenticated, getOrCreateOrg, requireMessagingTier, async (req, res) => {
    try {
      const org = req.organization;
      const user = req.user;
      const userId = user?.id || user.id;
      const conversationId = parseInt(routeParam(req.params.id), 10);
      
      if (isNaN(conversationId)) {
        return Errors.badRequest(res, "Invalid conversation ID");
      }
      
      // Verify conversation exists and user is a participant
      const [conversation] = await db
        .select()
        .from(teamConversations)
        .where(and(
          eq(teamConversations.id, conversationId),
          eq(teamConversations.organizationId, org.id)
        ));
      
      if (!conversation) {
        return Errors.notFound(res, "Conversation");
      }
      
      if (!conversation.participantIds?.includes(userId)) {
        return Errors.forbidden(res, "Not a participant of this conversation");
      }
      
      const messageSchema = z.object({
        body: z.string().min(1).max(10000),
        attachments: z.array(z.object({
          type: z.string(),
          url: z.string(),
          name: z.string(),
          size: z.number().optional(),
        })).optional(),
      });
      
      const parsed = messageSchema.safeParse(req.body);
      if (!parsed.success) {
        return Errors.badRequest(res, "Invalid request body", parsed.error.issues);
      }
      
      const { body, attachments } = parsed.data;
      
      // Insert the message
      const [message] = await db
        .insert(teamMessages)
        .values({
          conversationId,
          senderId: userId,
          body,
          attachments: attachments || null,
        })
        .returning();
      
      // Update conversation's lastMessageAt
      await db
        .update(teamConversations)
        .set({
          lastMessageAt: clock.now(),
          updatedAt: clock.now(),
        })
        .where(and(eq(teamConversations.id, conversationId), eq(teamConversations.organizationId, org.id)));

      // Broadcast via WebSocket so recipients get the message in real-time.
      // Only the conversation's participants may read it, so only they are sent it.
      const participants = new Set(conversation.participantIds);
      wsServer.broadcastToOrg(org.id, "message.new", { conversationId, message }, (id) => participants.has(id));

      // Parse @mentions and create notifications
      const mentionPattern = /@(\w+)/g;
      let match;
      const mentionedUsernames: string[] = [];
      const notNotified: string[] = [];
      while ((match = mentionPattern.exec(body)) !== null) {
        mentionedUsernames.push(match[1].toLowerCase());
      }
      if (mentionedUsernames.length > 0) {
        const allMembers = await db
          .select()
          .from(teamMembers)
          .where(and(eq(teamMembers.organizationId, org.id), eq(teamMembers.isActive, true)));
        const convName = conversation.name ?? (conversation.isDirect ? "direct message" : "group");
        // Nobody is sent words from a conversation they are not in, whatever their role (2026-12-28).
        const isKeptFrom = (m: (typeof allMembers)[number]) => !participants.has(m.userId);
        const mentioned = allMembers.filter(m =>
          m.userId !== userId &&
          mentionedUsernames.some(u =>
            (m.displayName ?? m.email ?? "").toLowerCase().replace(/\s+/g, "").startsWith(u)
          )
        );
        notNotified.push(...mentioned.filter(isKeptFrom).map(m => m.displayName || m.email || "A team member"));
        const notificationsToInsert = mentioned
          .filter(m => !isKeptFrom(m))
          .map(m => ({
            organizationId: org.id,
            userId: m.userId,
            type: "team_mention" as const,
            title: `You were mentioned in ${convName}`,
            message: body.slice(0, 80) + (body.length > 80 ? "…" : ""),
            entityType: "conversation",
            entityId: conversationId,
            metadata: { conversationId, senderId: userId },
          }));
        if (notificationsToInsert.length > 0) {
          await db.insert(notifications).values(notificationsToInsert);
        }
      }

      // `notNotified`: the people named who were not told, so the author can be.
      res.status(201).json({ ...message, notNotified });
    } catch (error) {
      logger.error("Send team message error", error);
      Errors.internal(res, error);
    }
  });

  // PATCH /api/team-messaging/conversations/:id/read - Mark messages as read
  api.patch("/api/team-messaging/conversations/:id/read", isAuthenticated, getOrCreateOrg, requireMessagingTier, async (req, res) => {
    try {
      const org = req.organization;
      const user = req.user;
      const userId = user?.id || user.id;
      const conversationId = parseInt(routeParam(req.params.id), 10);
      
      if (isNaN(conversationId)) {
        return Errors.badRequest(res, "Invalid conversation ID");
      }
      
      // Verify conversation exists and user is a participant
      const [conversation] = await db
        .select()
        .from(teamConversations)
        .where(and(
          eq(teamConversations.id, conversationId),
          eq(teamConversations.organizationId, org.id)
        ));
      
      if (!conversation) {
        return Errors.notFound(res, "Conversation");
      }
      
      if (!conversation.participantIds?.includes(userId)) {
        return Errors.forbidden(res, "Not a participant of this conversation");
      }
      
      const readSchema = z.object({
        messageIds: z.array(z.number()).optional(),
        upToMessageId: z.number().optional(),
      });
      
      const parsed = readSchema.safeParse(req.body);
      if (!parsed.success) {
        return Errors.badRequest(res, "Invalid request body", parsed.error.issues);
      }
      
      const { messageIds, upToMessageId } = parsed.data;
      const now = clock.now().toISOString();
      
      // Get messages to update
      let messagesToUpdate: typeof teamMessages.$inferSelect[] = [];
      
      if (messageIds && messageIds.length > 0) {
        messagesToUpdate = await db
          .select()
          .from(teamMessages)
          .where(and(
            eq(teamMessages.conversationId, conversationId),
            inArray(teamMessages.id, messageIds)
          ));
      } else if (upToMessageId) {
        messagesToUpdate = await db
          .select()
          .from(teamMessages)
          .where(and(
            eq(teamMessages.conversationId, conversationId),
            lt(teamMessages.id, upToMessageId + 1)
          ));
      } else {
        // Mark all messages in conversation as read
        messagesToUpdate = await db
          .select()
          .from(teamMessages)
          .where(eq(teamMessages.conversationId, conversationId));
      }
      
      // Update readBy for each message
      let updatedCount = 0;
      for (const msg of messagesToUpdate) {
        const currentReadBy = (msg.readBy as { userId: string; readAt: string; }[]) || [];
        const alreadyRead = currentReadBy.some(r => r.userId === userId);
        
        if (!alreadyRead) {
          const newReadBy = [...currentReadBy, { userId, readAt: now }];
          await db
            .update(teamMessages)
            .set({ readBy: newReadBy })
            .where(eq(teamMessages.id, msg.id));
          updatedCount++;
        }
      }
      
      res.json({ success: true, updatedCount });
    } catch (error) {
      logger.error("Mark messages read error", error);
      Errors.internal(res, error);
    }
  });

  // GET /api/team-messaging/presence - Get team member presence statuses
  api.get("/api/team-messaging/presence", isAuthenticated, getOrCreateOrg, requireMessagingTier, async (req, res) => {
    try {
      const org = req.organization;
      
      const presenceStatuses = await db
        .select()
        .from(teamMemberPresence)
        .where(eq(teamMemberPresence.organizationId, org.id));
      
      res.json(presenceStatuses);
    } catch (error) {
      logger.error("Get presence error", error);
      Errors.internal(res, error);
    }
  });

  // PATCH /api/team-messaging/presence - Update current user's presence status
  api.patch("/api/team-messaging/presence", isAuthenticated, getOrCreateOrg, requireMessagingTier, async (req, res) => {
    try {
      const org = req.organization;
      const user = req.user;
      const userId = user?.id || user.id;
      
      const presenceSchema = z.object({
        status: z.enum(["online", "away", "offline"]),
        deviceInfo: z.string().optional(),
      });
      
      const parsed = presenceSchema.safeParse(req.body);
      if (!parsed.success) {
        return Errors.badRequest(res, "Invalid request body", parsed.error.issues);
      }
      
      const { status, deviceInfo } = parsed.data;
      
      // Check if presence record exists
      const [existing] = await db
        .select()
        .from(teamMemberPresence)
        .where(and(
          eq(teamMemberPresence.organizationId, org.id),
          eq(teamMemberPresence.userId, userId)
        ));
      
      let presence;
      if (existing) {
        // Update existing
        [presence] = await db
          .update(teamMemberPresence)
          .set({
            status,
            lastSeenAt: clock.now(),
            deviceInfo: deviceInfo || existing.deviceInfo,
          })
          .where(and(eq(teamMemberPresence.id, existing.id), eq(teamMemberPresence.organizationId, org.id)))
          .returning();
      } else {
        // Insert new
        [presence] = await db
          .insert(teamMemberPresence)
          .values({
            organizationId: org.id,
            userId,
            status,
            lastSeenAt: clock.now(),
            deviceInfo: deviceInfo || null,
          })
          .returning();
      }
      
      // Cohesion Wave-1: broadcast the presence change to the org so every
      // teammate's presence dots update live instead of on their 30s poll.
      // Org-scoped; the 30s poll remains as the safety net. Fail-safe — the
      // presence row is already persisted.
      try {
        wsServer.broadcastToOrg(org.id, "presence.update", { userId, status });
      } catch (err) {
        logger.error(
          "Presence WebSocket broadcast failed (poll fallback remains)",
          err instanceof Error ? err : undefined,
        );
      }

      res.json(presence);
    } catch (error) {
      logger.error("Update presence error", error);
      Errors.internal(res, error);
    }
  });

  // ============================================
  // OFFER LETTERS & TEMPLATES (Phase 2.2-2.3 Acquisition)
  // ============================================

  // GET /api/offer-letters - List offer letters with optional filters
  api.get("/api/offer-letters", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const { status, batchId } = req.query;
      
      const filters: { status?: string; batchId?: string } = {};
      if (typeof status === 'string') filters.status = status;
      if (typeof batchId === 'string') filters.batchId = batchId;
      
      const letters = await linkedVisibleTo(org.id, await leadViewerForRequest(req), await storage.getOfferLetters(org.id, filters));
      res.json(letters);
    } catch (error) {
      logger.error("Get offer letters error", error);
      Errors.internal(res, error);
    }
  });

  // POST /api/offer-letters - Create a single offer letter
  api.post("/api/offer-letters", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const parsed = insertOfferLetterSchema.omit({ organizationId: true }).safeParse(req.body);
      
      if (!parsed.success) {
        return Errors.badRequest(res, "Invalid offer letter data", parsed.error.issues);
      }

      if (parsed.data.status === "queued") {
        const refusal = offerLetterQueueRefusal(parsed.data);
        if (refusal) return Errors.badRequest(res, refusal);
      }

      if (!(await mayOpenRecord(org.id, await leadViewerForRequest(req), { propertyId: parsed.data.propertyId }))) return Errors.notFound(res, "Property");

      const letter = await storage.createOfferLetter({
        ...parsed.data,
        organizationId: org.id,
      });
      
      res.status(201).json(letter);
    } catch (error) {
      logger.error("Create offer letter error", error);
      Errors.internal(res, error);
    }
  });

  // POST /api/offer-letters/batch - Create batch of offer letters
  api.post("/api/offer-letters/batch", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      
      const batchSchema = z.object({
        leadIds: z.array(z.number()).min(1),
        offerPercent: z.number().min(5).max(100),
        expirationDays: z.number().min(7).max(90).default(30),
        templateId: z.string().optional(),
        deliveryMethod: z.enum(["direct_mail", "email", "both"]).default("direct_mail"),
      });
      
      const parsed = batchSchema.safeParse(req.body);
      if (!parsed.success) {
        return Errors.badRequest(res, "Invalid batch data", parsed.error.issues);
      }
      
      const { leadIds, offerPercent, expirationDays, templateId, deliveryMethod } = parsed.data;
      
      // Get leads with properties to calculate offers
      // By id (DEFECT-0171): filtering the newest 5000 leads silently dropped
      // older selected leads, or failed the batch as "No valid leads".
      const selectedLeads = await storage.getLeadsByIds(org.id, leadIds);
      
      if (selectedLeads.length === 0) {
        return Errors.badRequest(res, "No valid leads found for batch");
      }
      
      // Get properties for the leads
      // Each selected lead's property, by seller, read whole (DEFECT-0171):
      // a property outside the newest 5000 left its lead "unpriceable".
      const sellerProperties = await readPropertiesBySellerIds(org.id, selectedLeads.map((l) => l.id));
      const propertyMap = new Map(sellerProperties.map(p => [p.sellerId, p]));
      
      // Generate batch ID
      const batchId = `batch_${clock.nowMs()}_${Math.random().toString(36).substring(2, 8)}`;
      const expirationDate = clock.now();
      expirationDate.setDate(expirationDate.getDate() + expirationDays);
      
      // A LEAD WE CANNOT PRICE DOES NOT GET A PRICED LETTER.
      //
      // This read `property?.assessedValue ? Number(...) : 0`, so a lead with no
      // linked property — or a property whose assessed value the county has not
      // published — produced `offerAmount: "0"` and `assessedValue: "0"` and a
      // real offer letter row was created for it. Zero is a PRICE here, stored
      // in the same column as every genuine offer and indistinguishable from
      // one, on a document whose whole purpose is to be sent to an owner.
      //
      // `offerPercent` is a caller-supplied knob and rightly has a value.
      // `assessedValue` is a MEASUREMENT read from a property record, and its
      // absence is not zero — it is the reason this lead cannot be priced yet.
      const priceable: typeof selectedLeads = [];
      const unpriceable: Array<{ leadId: number; reason: string }> = [];

      for (const lead of selectedLeads) {
        const property = propertyMap.get(lead.id);
        if (!property) {
          unpriceable.push({ leadId: lead.id, reason: "no property is linked to this lead" });
          continue;
        }
        const raw = property.assessedValue === null || property.assessedValue === undefined
          ? null
          : Number(property.assessedValue);
        if (raw === null || !Number.isFinite(raw) || raw <= 0) {
          unpriceable.push({
            leadId: lead.id,
            reason: "no assessed value on file for the linked property",
          });
          continue;
        }
        priceable.push(lead);
      }

      if (priceable.length === 0) {
        return Errors.badRequest(
          res,
          "None of the selected leads can be priced: every one is missing an " +
            "assessed value, and an offer letter without a price is not a draft " +
            "to fix later — it is a document with a wrong number in it.",
          unpriceable,
        );
      }

      // Create offer letters for each lead we can actually price
      const lettersToCreate = priceable.map(lead => {
        const property = propertyMap.get(lead.id)!;
        const assessedValue = Number(property.assessedValue);
        const offerAmount = Math.round(assessedValue * (offerPercent / 100));
        
        return {
          organizationId: org.id,
          leadId: lead.id,
          propertyId: property.id,
          offerAmount: offerAmount.toString(),
          offerPercent: offerPercent.toString(),
          assessedValue: assessedValue.toString(),
          expirationDays,
          expirationDate,
          templateId: templateId || null,
          status: "draft",
          deliveryMethod,
          batchId,
        };
      });
      
      const createdLetters = await storage.createOfferLettersBatch(lettersToCreate as any);

      // ── The land vertical enters the canonical loop ────────────────────────
      //
      // Drafting an offer letter is the DELIBERATE ACT: the number stops being
      // exploratory and becomes a document addressed to an owner. That is the
      // same moment the flip analyzer records on, and for the same stated
      // reason — recording on every recompute would fill decision memory with
      // keystrokes.
      //
      // Until now land recorded nothing, so its Today outcome prompt
      // (`/api/decisions/due`) was structurally empty and calibration had
      // nothing to grade, while fix-and-flip and lot pricing were the only two
      // surfaces closing the loop.
      //
      // BEST-EFFORT, IN ITS OWN TRY/CATCH, AFTER the letters are written. Every
      // check that could refuse these offers has already passed and the letters
      // exist; letting a bookkeeping failure throw here would turn a created
      // batch into a 500 the operator reads as "nothing happened". This can
      // only ever ADD a record. The flip analyzer records BEFORE its insert
      // because its offer row carries the decision id in the same INSERT —
      // `offer_letters` has no such column, so there is nothing to order
      // against and the safer direction wins.
      //
      // No scenario is frozen with these. The batch prices from assessed value
      // and an operator-supplied percent; it computes no exit model, so there
      // is no economics to cite. `recordDecision` accepts an empty scenario
      // list, and citing one the batch never ran would be worse than citing
      // none.
      try {
        const { recordDecision } = await import("./services/decisions/decisionStore");
        const actorRef = String((req.user as { id?: string | number } | undefined)?.id ?? "unknown");
        for (const letter of createdLetters) {
          if (!letter.propertyId) continue;
          await recordDecision(org.id, {
            subjectType: "property",
            subjectId: letter.propertyId,
            kind: "offer",
            choice: `Offer $${Number(letter.offerAmount).toLocaleString()} (${offerPercent}% of assessed)`,
            rationale:
              `Drafted in an offer-letter batch: ${offerPercent}% of an assessed value of ` +
              `$${Number(letter.assessedValue).toLocaleString()}, expiring in ${expirationDays} days, ` +
              `delivered by ${deliveryMethod.replace("_", " ")}.`,
            actorType: "user",
            // The real authority: this route sits behind isAuthenticated +
            // getOrCreateOrg and the operator selected these leads by hand.
            // Naming a generic "autonomous" or "system" here would be false.
            authority: "org_member:offer_letter_batch",
            actorRef,
            // The offer-letter batch prices land off assessed value — the
            // land rule set shaped it (BI91).
            strategyPackId: "land_flipper",
            strategyPackVersion: null,
            assumptions: [
              {
                key: "offerPercent",
                value: `${offerPercent}% of assessed value`,
                origin: "user" as const,
                basis: "Chosen by the operator for this batch",
              },
            ],
            alternatives: [],
            // The offer's own expiry IS the review date: that is the day the
            // operator learns whether it landed. `reviewDueAt` is
            // required-nullable precisely so a decision nobody will revisit is
            // distinguishable from one whose review was forgotten — an offer
            // letter is squarely the first kind, so it says so rather than
            // passing null.
            reviewDueAt: expirationDate,
          });
        }
      } catch (err) {
        logger.warn(
          `[offer-letters] batch ${batchId}: letters were created but the decision ` +
            `record failed — the offers stand, the loop entry did not`,
          err instanceof Error ? err : undefined,
        );
      }

      if (unpriceable.length > 0) {
        logger.info(
          `[offer-letters] batch ${batchId}: skipped ${unpriceable.length} of ` +
            `${selectedLeads.length} lead(s) that could not be priced`,
        );
      }

      res.status(201).json({
        batchId,
        count: createdLetters.length,
        letters: createdLetters,
        // Named, not silently dropped: the operator selected these leads and is
        // owed an account of why they are not in the batch.
        skipped: unpriceable,
      });
    } catch (error) {
      logger.error("Create batch offer letters error", error);
      Errors.internal(res, error);
    }
  });

  // PUT /api/offer-letters/:id - Update an offer letter
  api.put("/api/offer-letters/:id", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const id = parseInt(routeParam(req.params.id));
      
      if (isNaN(id)) {
        return Errors.badRequest(res, "Invalid offer letter ID");
      }
      
      const existing = await storage.getOfferLetter(org.id, id);
      if (!existing || !(await mayOpenRecord(org.id, await leadViewerForRequest(req), existing))) {
        return Errors.notFound(res, "Offer letter");
      }
      
      const parsed = insertOfferLetterSchema.partial().safeParse(req.body);
      if (!parsed.success) {
        return Errors.badRequest(res, "Invalid update data", parsed.error.issues);
      }
      if (!(await mayOpenRecord(org.id, await leadViewerForRequest(req), { propertyId: parsed.data.propertyId }))) return Errors.notFound(res, "Property");
      
      // Once a letter is queued its text is what is mailed (or was): changing it
      // then would leave a record that disagrees with the paper.
      if (
        parsed.data.letterContent !== undefined &&
        parsed.data.letterContent !== existing.letterContent &&
        existing.status !== "draft"
      ) {
        return Errors.badRequest(res, "Only a draft's letter text can be changed. This letter is already queued or sent.");
      }
      if (parsed.data.status === "queued") {
        const refusal = offerLetterQueueRefusal({ ...existing, ...parsed.data });
        if (refusal) return Errors.badRequest(res, refusal);
      }

      const updated = await storage.updateOfferLetter(id, parsed.data, org.id);
      res.json(updated);
    } catch (error) {
      logger.error("Update offer letter error", error);
      Errors.internal(res, error);
    }
  });

  // DELETE /api/offer-letters/:id - Delete an offer letter
  api.delete("/api/offer-letters/:id", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const id = parseInt(routeParam(req.params.id));
      
      if (isNaN(id)) {
        return Errors.badRequest(res, "Invalid offer letter ID");
      }
      
      const existing = await storage.getOfferLetter(org.id, id);
      if (!existing || !(await mayOpenRecord(org.id, await leadViewerForRequest(req), existing))) {
        return Errors.notFound(res, "Offer letter");
      }
      
      await storage.deleteOfferLetter(id, org.id);
      res.json({ success: true });
    } catch (error) {
      logger.error("Delete offer letter error", error);
      Errors.internal(res, error);
    }
  });

  // POST /api/offer-letters/:id/send - Queue offer letter for sending
  api.post("/api/offer-letters/:id/send", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const id = parseInt(routeParam(req.params.id));
      
      if (isNaN(id)) {
        return Errors.badRequest(res, "Invalid offer letter ID");
      }
      
      const letter = await storage.getOfferLetter(org.id, id);
      if (!letter || !(await mayOpenRecord(org.id, await leadViewerForRequest(req), letter))) {
        return Errors.notFound(res, "Offer letter");
      }
      
      if (letter.status !== "draft") {
        return Errors.badRequest(res, "Only draft offers can be queued for sending");
      }
      
      const refusal = offerLetterQueueRefusal(letter);
      if (refusal) return Errors.badRequest(res, refusal);

      // Queued means mailed: the offer-mail worker
      // (services/settlementRail/offerMailTransport.ts) prints and charges for it
      // within minutes, or returns it to draft with the reason on responseNotes.
      const updated = await storage.updateOfferLetter(id, {
        status: "queued",
      }, org.id);
      
      res.json(updated);
    } catch (error) {
      logger.error("Send offer letter error", error);
      Errors.internal(res, error);
    }
  });

  // GET /api/offer-templates - List offer templates
  api.get("/api/offer-templates", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const templates = await storage.getOfferTemplates(org.id);
      res.json(templates);
    } catch (error) {
      logger.error("Get offer templates error", error);
      Errors.internal(res, error);
    }
  });

  // POST /api/offer-templates - Create offer template
  api.post("/api/offer-templates", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const parsed = insertOfferTemplateSchema.omit({ organizationId: true }).safeParse(req.body);
      
      if (!parsed.success) {
        return Errors.badRequest(res, "Invalid template data", parsed.error.issues);
      }
      
      const template = await storage.createOfferTemplate({
        ...parsed.data,
        organizationId: org.id,
      });
      
      res.status(201).json(template);
    } catch (error) {
      logger.error("Create offer template error", error);
      Errors.internal(res, error);
    }
  });

  // PUT /api/offer-templates/:id - Update offer template
  api.put("/api/offer-templates/:id", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const id = parseInt(routeParam(req.params.id));
      
      if (isNaN(id)) {
        return Errors.badRequest(res, "Invalid template ID");
      }
      
      const existing = await storage.getOfferTemplate(org.id, id);
      if (!existing) {
        return Errors.notFound(res, "Template");
      }
      
      const parsed = insertOfferTemplateSchema.partial().safeParse(req.body);
      if (!parsed.success) {
        return Errors.badRequest(res, "Invalid update data", parsed.error.issues);
      }
      
      const updated = await storage.updateOfferTemplate(id, parsed.data, org.id);
      res.json(updated);
    } catch (error) {
      logger.error("Update offer template error", error);
      Errors.internal(res, error);
    }
  });

  // DELETE /api/offer-templates/:id - Delete offer template
  api.delete("/api/offer-templates/:id", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const id = parseInt(routeParam(req.params.id));
      
      if (isNaN(id)) {
        return Errors.badRequest(res, "Invalid template ID");
      }
      
      const existing = await storage.getOfferTemplate(org.id, id);
      if (!existing) {
        return Errors.notFound(res, "Template");
      }
      
      await storage.deleteOfferTemplate(id, org.id);
      res.json({ success: true });
    } catch (error) {
      logger.error("Delete offer template error", error);
      Errors.internal(res, error);
    }
  });

  // ============================================
  // PROPERTY LISTINGS (Phase 4.1)
  // ============================================

  // GET /api/listings - List all listings with optional status filter
  api.get("/api/listings", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const status = req.query.status as string | undefined;
      const listings = await storage.getPropertyListings(org.id, status ? { status } : undefined);
      res.json(listings);
    } catch (error) {
      logger.error("Get listings error", error);
      Errors.internal(res, error);
    }
  });

  // GET /api/listings/:id - Get listing by ID
  api.get("/api/listings/:id", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const id = parseInt(routeParam(req.params.id));
      
      if (isNaN(id)) {
        return Errors.badRequest(res, "Invalid listing ID");
      }
      
      const listing = await storage.getPropertyListing(org.id, id);
      if (!listing) {
        return Errors.notFound(res, "Listing");
      }
      
      res.json(listing);
    } catch (error) {
      logger.error("Get listing error", error);
      Errors.internal(res, error);
    }
  });

  // Fields only publish / unpublish / take-down / the counters write — never
  // a request body (DEFECT-0173 audit).
  const LISTING_SYSTEM_FIELDS = {
    syndicationTargets: true,
    publishedAt: true,
    soldAt: true,
    viewCount: true,
    inquiryCount: true,
  } as const;

  /** What is wrong with a listing's prices, in words for the person who typed them; null when they can be saved. */
  const listingPriceProblem = (l: { askingPrice?: string; minimumPrice?: string | null }): string | null => {
    const isAPrice = (v: string) => /^\d+(\.\d+)?$/.test(v) && Number(v) > 0;
    if (l.askingPrice !== undefined && !isAPrice(l.askingPrice)) return "The asking price has to be a number above zero.";
    if (l.minimumPrice != null && !isAPrice(l.minimumPrice)) return "The lowest price you'd take has to be a number above zero.";
    return null;
  };

  // POST /api/listings - Create new listing
  api.post("/api/listings", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      // Content only (DEFECT-0173 audit): a listing is born a draft. This
      // accepted `syndicationTargets` — a saved external `listingId` is what
      // take-down aims a platform-credentialed DELETE at — plus `status`
      // ("active" without publishing) and the counters. The client sends
      // `status: "draft"`, which is the only status it may name.
      // The compliance acknowledgement is a flag on the request, not a listing
      // field: taken off before the strict listing schema reads the body.
      const { ackComplianceWarning, ...listingBody } = (req.body ?? {}) as Record<string, unknown>;
      const parsed = insertPropertyListingSchema
        .omit({ ...LISTING_SYSTEM_FIELDS, organizationId: true })
        .extend({ status: z.literal("draft").optional() })
        .strict()
        .safeParse(listingBody);
      
      if (!parsed.success) {
        return Errors.badRequest(res, "Invalid listing data", parsed.error.issues);
      }
      const badPrice = listingPriceProblem(parsed.data);
      if (badPrice) return Errors.badRequest(res, badPrice);
      
      // Verify property belongs to this org
      const property = await storage.getProperty(org.id, parsed.data.propertyId);
      if (!property) {
        return Errors.badRequest(res, "Property not found or doesn't belong to your organization");
      }
      // Only land the org holds can be offered (DEFECT-0174).
      const notOfferable = offerabilityRefusal(property.status);
      if (notOfferable) return Errors.badRequest(res, notOfferable);
      // V-Tax-1 T4b: nor land still held by a tax position (not yet marketable in RangeMeridian).
      if (!(await refuseRedeemableDeedSpend(res, org.id, parsed.data.propertyId, "Listing this property"))) return;
      // Assignment compliance (Leg 3, coordinator ruling 2026-11-05): creating
      // a listing for a property held under an assignable contract is gated
      // like publishing it — a block refuses, a warn needs a recorded ack.
      const compliance = await offerComplianceGate({
        organizationId: org.id,
        userId: req.user?.id ?? null,
        property: { id: property.id, status: property.status, state: property.state },
        surface: "listing_create",
        acknowledged: ackComplianceWarning === true,
      });
      if (!compliance.ok) return sendComplianceRefusal(res, compliance.status, compliance.body);
      
      // Check if listing already exists for this property
      const existing = await storage.getPropertyListingByPropertyId(org.id, parsed.data.propertyId);
      if (existing) {
        return Errors.badRequest(
          res,
          existing.status === "withdrawn"
            ? "This property already has a listing, taken off the market. Open Listings to change it and put it back."
            : "This property already has a listing. Open Listings to change it.",
        );
      }
      
      const listing = await storage.createPropertyListing({
        ...parsed.data,
        organizationId: org.id,
      });
      
      res.status(201).json(listing);
    } catch (error) {
      logger.error("Create listing error", error);
      Errors.internal(res, error);
    }
  });

  // PUT /api/listings/:id - Update listing
  api.put("/api/listings/:id", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const id = parseInt(routeParam(req.params.id));
      
      if (isNaN(id)) {
        return Errors.badRequest(res, "Invalid listing ID");
      }
      
      const existing = await storage.getPropertyListing(org.id, id);
      if (!existing) {
        return Errors.notFound(res, "Listing");
      }
      
      // Content only (DEFECT-0173 audit). This accepted the whole insert
      // schema: a client could write `syndicationTargets` — including the
      // external `listingId` the take-down route trusts, so two requests
      // aimed a platform-credentialed DELETE at another tenant's listing —
      // and `status` (active without publishing), `propertyId` (repoint at a
      // sold parcel) and `organizationId` (move the listing to another org).
      // Those change only through publish / unpublish / take-down.
      const parsed = insertPropertyListingSchema
        .omit({ ...LISTING_SYSTEM_FIELDS, organizationId: true, status: true, propertyId: true })
        .partial()
        .strict()
        .safeParse(req.body);
      if (!parsed.success) {
        return Errors.badRequest(res, "Invalid update data", parsed.error.issues);
      }
      const badPrice = listingPriceProblem(parsed.data);
      if (badPrice) return Errors.badRequest(res, badPrice);

      const updated = await storage.updatePropertyListing(id, parsed.data, org.id);
      res.json(updated);
    } catch (error) {
      logger.error("Update listing error", error);
      Errors.internal(res, error);
    }
  });

  // DELETE /api/listings/:id - Delete listing
  api.delete("/api/listings/:id", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const id = parseInt(routeParam(req.params.id));
      
      if (isNaN(id)) {
        return Errors.badRequest(res, "Invalid listing ID");
      }
      
      const existing = await storage.getPropertyListing(org.id, id);
      if (!existing) {
        return Errors.notFound(res, "Listing");
      }
      
      await storage.deletePropertyListing(id, org.id);
      res.json({ success: true });
    } catch (error) {
      logger.error("Delete listing error", error);
      Errors.internal(res, error);
    }
  });

  // POST /api/listings/:id/publish - Publish to syndication targets
  //
  // Real syndication: looks up the listing's underlying property, builds a
  // NormalizedListing, then calls listingSyndication.syndicateListing() for
  // each requested platform. Per-platform results are written back to the
  // listing's syndicationTargets jsonb log so the UI can render history.
  //
  // - Honors SIMULATION_MODE (category "listings"): test orgs never POST to
  //   real partner APIs; would-have-happened payloads are written to
  //   simulated_actions instead.
  // - Idempotent against rapid clicks: any platform attempted in the last
  //   60s for this same listing is skipped with status "idempotent_skip".
  // - Returns { platforms: [{ platform, status, error?, listingUrl?, listingId? }] }
  //   per syndication call site contract.
  api.post(
    "/api/listings/:id/publish",
    isAuthenticated,
    getOrCreateOrg,
    idempotencyMiddleware,
    async (req, res) => {
      try {
        const org = req.organization;
        const id = parseInt(routeParam(req.params.id));

        if (isNaN(id)) {
          return Errors.badRequest(res, "Invalid listing ID");
        }

        const listing = await storage.getPropertyListing(org.id, id);
        if (!listing) {
          return Errors.notFound(res, "Listing");
        }

        // ── Plan-tier gate: marketplace_syndication is Scale+ only.
        // Lower tiers can still preview (dryRun) but real fan-out is blocked.
        const tier = effectiveTierFor(org);
        const tierFeatures: readonly string[] =
          SUBSCRIPTION_TIERS[tier]?.features ?? [];
        const hasSyndicationFeature = tierFeatures.includes(
          "marketplace_syndication"
        );

        // Accept BOTH the legacy { targets } shape and the new { platforms } shape
        // so we don't break any existing callers (the legacy stub used "targets").
        const platformsInput: unknown =
          req.body?.platforms ?? req.body?.targets;
        const dryRun: boolean = req.body?.dryRun === true;

        if (!Array.isArray(platformsInput) || platformsInput.length === 0) {
          return Errors.badRequest(
            res,
            "Please specify at least one syndication platform"
          );
        }

        // Known platforms only, canonical (Lands of America posts as
        // Land.com), each once (DEFECT-0182 audit).
        const platforms = listingSyndication.normalizePlatformRequest(platformsInput);

        if (platforms.length === 0) {
          return Errors.badRequest(
            res,
            "No recognized syndication platforms in request"
          );
        }

        // ── Idempotency: skip platforms already attempted in the last 60s.
        // Without this, double-clicking "Publish" creates duplicate listings.
        const existingTargets = (listing.syndicationTargets ?? []) as Array<{
          platform: string;
          status: string;
          postedAt?: string;
          listingId?: string;
          listingUrl?: string;
          error?: string;
        }>;
        const now = clock.nowMs();
        const recentByPlatform = new Map<string, (typeof existingTargets)[number]>();
        for (const t of existingTargets) {
          if (!t.postedAt) continue;
          const ageMs = now - new Date(t.postedAt).getTime();
          if (Number.isFinite(ageMs) && ageMs < 60_000) {
            recentByPlatform.set(listingSyndication.canonicalPlatform(t.platform), t);
          }
        }

        // Load the underlying property + org for the NormalizedListing builder
        const [property] = await db
          .select()
          .from(properties)
          .where(
            and(
              eq(properties.id, listing.propertyId),
              eq(properties.organizationId, org.id)
            )
          );

        if (!property) {
          return Errors.notFound(res, "Property for listing");
        }
        // Publishing re-checks: a listing created while the land was held
        // must not publish after it sold (DEFECT-0174).
        const notOfferable = offerabilityRefusal(property.status);
        if (notOfferable) return Errors.badRequest(res, notOfferable);
        if (!(await refuseRedeemableDeedSpend(res, org.id, property.id, "Publishing this listing"))) return;
        // Assignment compliance (Leg 3): publishing offers the property; one
        // held under an assignable contract is gated by its state's rule. A
        // dry run sees a warn without needing an ack; a real publish records it.
        const compliance = await offerComplianceGate({
          organizationId: org.id,
          userId: req.user?.id ?? null,
          property: { id: property.id, status: property.status, state: property.state },
          surface: "listing_publish",
          acknowledged: req.body?.ackComplianceWarning === true,
          previewOnly: dryRun,
        });
        if (!compliance.ok) return sendComplianceRefusal(res, compliance.status, compliance.body);

        const [orgRow] = await db
          .select()
          .from(organizations)
          .where(eq(organizations.id, org.id));

        const normalizedListing =
          await listingSyndication.buildNormalizedListing(
            property,
            orgRow,
            listingSyndication.listingContentForChannels(listing),
          );

        // ── Per-platform fan-out
        const simulated = shouldSimulate("listings", orgRow ?? null);
        const platformsToSyndicate: typeof platforms = [];
        const earlyResults: Array<{
          platform: string;
          status: "sent" | "missing_credentials" | "failed" | "idempotent_skip" | "simulated" | "dry_run";
          error?: string;
          listingId?: string;
          listingUrl?: string;
          deepLinkUrl?: string;
          manualInstructions?: string;
        }> = [];

        // A channel holding a live posting — or one still coming down — is
        // never re-posted, and its saved entry (with the external id
        // take-down needs) is never replaced (DEFECT-0182). A dry-run or a
        // credentials skip used to overwrite an ACTIVE target with
        // "preview" and no listingId, orphaning the live posting.
        const occupiedPlatforms = new Set<string>(
          existingTargets
            .filter((t) => OCCUPIED_TARGET_STATUSES.includes(t.status))
            .map((t) => listingSyndication.canonicalPlatform(t.platform)),
        );

        for (const p of platforms) {
          if (occupiedPlatforms.has(p)) {
            const name = listingSyndication.PLATFORMS[p].name;
            const isUp = existingTargets.some((t) => t.status === "active" && listingSyndication.canonicalPlatform(t.platform) === p);
            earlyResults.push({
              platform: p,
              status: "idempotent_skip",
              error: isUp
                ? `This listing is already up on ${name}.`
                : `An earlier ad on ${name} is still marked as up. Open this listing's details, say it has been taken down, then publish again.`,
            });
            continue;
          }
          // 1. Idempotency check
          if (recentByPlatform.has(p)) {
            earlyResults.push({
              platform: p,
              status: "idempotent_skip",
              error: "You published here less than a minute ago. Wait a minute, then publish again.",
            });
            continue;
          }

          // 2. Plan-tier gate (skip everything for non-Scale+ users except
          // dry-run previews). Craigslist is allowed on every tier because
          // it generates a copy/paste template, no API call.
          if (!hasSyndicationFeature && p !== "craigslist" && !dryRun) {
            earlyResults.push({
              platform: p,
              status: "missing_credentials",
              error: "Marketplace syndication requires a Scale plan or higher",
              manualInstructions: `Channel publishing is on the Scale plan and up. Even there, ${listingSyndication.PLATFORMS[p].name} posts only on your own ${listingSyndication.PLATFORMS[p].name} account, which RangeMeridian can't connect yet — post this listing there yourself.`,
            });
            continue;
          }

          // 3. Account gate: an API channel posts on the org's OWN account
          // (founder decision 2026-10-20 #3), never on RangeMeridian env keys.
          const cfg = listingSyndication.PLATFORMS[p];
          if (!(await listingSyndication.customerAccountConnected(org.id, p))) {
            earlyResults.push({
              platform: p,
              status: "missing_credentials",
              error: `${cfg.name} is not connected to your own account`,
              manualInstructions: `Automatic posting to ${cfg.name} runs on your own ${cfg.name} account, and RangeMeridian can't connect one yet. Post this listing on ${cfg.name} yourself.`,
            });
            continue;
          }

          // 4. Dry run mode (UI preview)
          if (dryRun) {
            earlyResults.push({ platform: p, status: "dry_run" });
            continue;
          }

          // 5. Simulation mode (test org / SIMULATION_MODE=true)
          if (simulated) {
            await recordSimulatedAction(
              "listings",
              `syndicate.${p}`,
              {
                listingId: listing.id,
                propertyId: listing.propertyId,
                platform: p,
                askingPrice: normalizedListing.askingPrice,
                acreage: normalizedListing.acreage,
              },
              orgRow ?? { id: org.id }
            );
            earlyResults.push({ platform: p, status: "simulated" });
            continue;
          }

          // Otherwise, queue for real syndication
          platformsToSyndicate.push(p);
        }

        // 6. Real fan-out for whatever survived the gates
        const realResults = platformsToSyndicate.length
          ? await listingSyndication.syndicateListing(
              normalizedListing,
              platformsToSyndicate
            )
          : [];

        const realResultsByPlatform = new Map(
          realResults.map((r) => [r.platform, r])
        );

        // Combine early-decided + real-fanout, preserving the request order
        const finalResults = platforms.map((p) => {
          const early = earlyResults.find((r) => r.platform === p);
          if (early) return early;
          const r = realResultsByPlatform.get(p);
          if (!r) {
            return {
              platform: p,
              status: "failed" as const,
              error: "No result returned from syndication service",
            };
          }
          return {
            platform: r.platform,
            // "manual" (never "sent") for copy the operator posts by hand,
            // and the paste text itself rides along — without it the one
            // real Craigslist deliverable never reached the UI (L-P3).
            status: listingSyndication.publishStatusForResult(r),
            error: r.error,
            listingId: r.listingId,
            listingUrl: r.listingUrl,
            deepLinkUrl: r.deepLinkUrl,
            preformattedText: r.preformattedText,
            manualInstructions: r.manualInstructions,
            requiresManualAction: r.requiresManualAction,
          };
        });

        // 7. Persist results into the listing's syndicationTargets log
        // Merge: keep any pre-existing entries for other platforms, replace
        // entries for platforms we just touched.
        const touched = new Set(
          finalResults.map((r) => r.platform).filter((p) => !occupiedPlatforms.has(p)),
        );
        const carriedOver = existingTargets.filter(
          (t) => !touched.has(listingSyndication.canonicalPlatform(t.platform))
        );
        const stamp = clock.now().toISOString();
        const newEntries = finalResults.filter((r) => touched.has(r.platform)).map((r) => ({
          platform: r.platform,
          listingId: r.listingId,
          listingUrl: r.listingUrl,
          status:
            r.status === "manual"
              ? // Copy/paste text is not a live posting (DEFECT-0182 audit).
                MANUAL_POSTING
              : r.status === "sent"
              ? "active"
              : r.status === "simulated"
              ? "simulated"
              : r.status === "dry_run"
              ? "preview"
              : r.status === "idempotent_skip"
              ? "duplicate_suppressed"
              : r.status === "missing_credentials"
              ? "needs_credentials"
              : "failed",
          postedAt: stamp,
          error: r.error,
        }));

        const merged = [...carriedOver, ...newEntries];
        // Copy/paste text is not a publication (DEFECT-0182 audit): a
        // Craigslist-only run flipped the listing active and reported it
        // published.
        const anySent = finalResults.some(
          (r) =>
            (r.status === "sent" && !("requiresManualAction" in r && r.requiresManualAction && !r.listingId)) ||
            r.status === "simulated"
        );

        await storage.updatePropertyListing(id, {
          status: anySent ? "active" : listing.status,
          syndicationTargets: merged,
          publishedAt: anySent ? clock.now() : listing.publishedAt ?? null,
        }, org.id);

        logger.info("Listing publish fan-out complete", {
          source: "routes-team-messaging",
          metadata: {
            listingId: id,
            orgId: org.id,
            simulated,
            dryRun,
            platforms: finalResults.map((r) => ({
              platform: r.platform,
              status: r.status,
            })),
          },
        });

        return res.json({ platforms: finalResults });
      } catch (error) {
        logger.error("Publish listing error", error);
        Errors.internal(res, error);
      }
    }
  );

  // POST /api/listings/:id/targets/:platform/confirm-removed
  // A channel with no take-down API (or one whose take-down keeps failing)
  // can only be removed by hand. The operator's confirmation is its exit
  // from `manual_action_required` / `withdrawal_failed` — without it the
  // channel stayed "occupied" forever and could never be re-listed
  // (DEFECT-0182 audit). Recorded as the operator's word, not the provider's.
  api.post("/api/listings/:id/targets/:platform/confirm-removed", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const id = parseInt(routeParam(req.params.id));
      if (isNaN(id)) return Errors.badRequest(res, "Invalid listing ID");
      const listing = await storage.getPropertyListing(org.id, id);
      if (!listing) return Errors.notFound(res, "Listing");
      const platform = listingSyndication.canonicalPlatform(routeParam(req.params.platform));
      const targets = listing.syndicationTargets ?? [];
      // Prefer the entry awaiting removal: a legacy alias row may sit beside it.
      const matches = targets
        .map((t, i) => ({ t, i }))
        .filter(({ t }) => listingSyndication.canonicalPlatform(t.platform) === platform);
      if (matches.length === 0) return Errors.notFound(res, "Channel");
      const idx = (matches.find(({ t }) => t.status === "manual_action_required" || t.status === "withdrawal_failed") ?? matches[0]).i;
      if (targets[idx].status !== "manual_action_required" && targets[idx].status !== "withdrawal_failed") {
        return Errors.badRequest(res, `This channel is "${targets[idx].status}"; only a channel awaiting manual removal can be confirmed removed.`);
      }
      const next = [...targets];
      next[idx] = {
        ...targets[idx],
        status: "removed",
        error: undefined,
        removalSource: "operator",
        removedAt: clock.now().toISOString(),
        removedBy: req.user?.id,
      };
      const updated = await storage.updatePropertyListing(id, { syndicationTargets: next }, org.id);
      res.json(updated);
    } catch (error: unknown) {
      logger.error("Confirm channel removal error", error instanceof Error ? error : undefined);
      Errors.internal(res, error);
    }
  });

  // POST /api/listings/:id/unpublish - Remove from syndication
  api.post("/api/listings/:id/unpublish", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const id = parseInt(routeParam(req.params.id));
      
      if (isNaN(id)) {
        return Errors.badRequest(res, "Invalid listing ID");
      }
      
      const listing = await storage.getPropertyListing(org.id, id);
      if (!listing) {
        return Errors.notFound(res, "Listing");
      }
      
      // Withdraw locally; say what each CHANNEL still needs (DEFECT-0173).
      // This marked every target "removed" — including ones that had failed
      // or were only previews — with no provider call, so a listing still
      // live on a portal read as pulled everywhere. A target that was live
      // is now `withdrawal_requested` (take it down per channel, verified by
      // the provider) or `manual_action_required` (no API or no external id);
      // one that never went out keeps its status.
      const syndicationTargets = withdrawnTargets(listing.syndicationTargets);

      const updated = await storage.updatePropertyListing(
        id,
        { status: "withdrawn", syndicationTargets },
        org.id,
      );
      
      res.json(updated);
    } catch (error) {
      logger.error("Unpublish listing error", error);
      Errors.internal(res, error);
    }
  });

  // POST /api/listings/:id/mark-listed - Record the operator's word that
  // this listing is on the market (L-DEF-1, Option C).
  //
  // `listed` means exactly one thing: the operator states they posted this
  // listing themselves, wherever they posted it. It is recorded as the
  // operator's word, not a channel's — the same attestation pattern as
  // confirm-removed. The write touches ONLY status + publishedAt (the
  // on-market date the forecasting code reads for days-on-market):
  // syndicationTargets keep saying exactly what RangeMeridian itself did
  // (manual_posting, needs_credentials, …), and `active` keeps its strict
  // meaning — a provider accepted a posting through RangeMeridian. No publish run
  // is required first. A sold listing refuses (off the market);
  // an already-`active` listing refuses too — downgrading it to `listed`
  // would understate a provider-proven fact. Re-marking a `listed` listing
  // is a no-op: the original on-market date stands.
  //
  // A WITHDRAWN listing goes back on the market here (2026-12-31): the
  // Unpublish dialog promises it can, and nothing let it, so a customer whose
  // buyer fell through had to delete the listing and type it again. It is a
  // new offer, so it answers the questions publishing asks: is the land still
  // theirs to offer, and has the state's rule been read. Its on-market date
  // starts again.
  api.post("/api/listings/:id/mark-listed", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const id = parseInt(routeParam(req.params.id));
      if (isNaN(id)) return Errors.badRequest(res, "Invalid listing ID");
      const listing = await storage.getPropertyListing(org.id, id);
      if (!listing) return Errors.notFound(res, "Listing");
      if (listing.status === "sold") {
        return Errors.badRequest(res, "This listing is sold; a listing that is off the market cannot be marked as listed.");
      }
      if (listing.status === "active") {
        return Errors.badRequest(res, "This listing is already active — a channel accepted its posting through RangeMeridian.");
      }
      if (listing.status === "listed") return res.json(listing);
      if (listing.status === "withdrawn") {
        const property = await storage.getProperty(org.id, listing.propertyId);
        if (!property) return Errors.notFound(res, "Property for listing");
        const notOfferable = offerabilityRefusal(property.status);
        if (notOfferable) return Errors.badRequest(res, notOfferable);
        if (!(await refuseRedeemableDeedSpend(res, org.id, property.id, "Putting this listing back on the market"))) return;
        const compliance = await offerComplianceGate({
          organizationId: org.id,
          userId: req.user?.id ?? null,
          property: { id: property.id, status: property.status, state: property.state },
          surface: "listing_publish",
          acknowledged: (req.body as { ackComplianceWarning?: unknown } | undefined)?.ackComplianceWarning === true,
        });
        if (!compliance.ok) return sendComplianceRefusal(res, compliance.status, compliance.body);
      }
      const updated = await storage.updatePropertyListing(
        id,
        { status: "listed", publishedAt: clock.now() },
        org.id,
      );
      res.json(updated);
    } catch (error: unknown) {
      logger.error("Mark listing as listed error", error instanceof Error ? error : undefined);
      Errors.internal(res, error);
    }
  });

  // ============================================

  // ── Named Channels ─────────────────────────────────────────────────────────
  // Channels are teamConversations with isDirect=false and a name.
  // Three seed channels (#general, #acquisitions, #closings) are created when
  // an org is provisioned. These routes let users create more and list them.

  // GET /api/team-messaging/channels - List named channels for the org
  api.get("/api/team-messaging/channels", isAuthenticated, getOrCreateOrg, requireMessagingTier, async (req, res) => {
    try {
      const org = req.organization;
      const user = req.user;
      const userId = user?.id || user.id;

      // Ensure seed channels exist for this org
      const existing = await db
        .select()
        .from(teamConversations)
        .where(and(
          eq(teamConversations.organizationId, org.id),
          eq(teamConversations.isDirect, false),
        ));

      if (existing.length === 0) {
        const seeds = ["#general", "#acquisitions", "#closings"];
        for (const name of seeds) {
          await db.insert(teamConversations).values({
            organizationId: org.id,
            name,
            isDirect: false,
            createdBy: userId,
            participantIds: [userId],
            status: "active",
          }).onConflictDoNothing();
        }
        const seeded = await db
          .select()
          .from(teamConversations)
          .where(and(
            eq(teamConversations.organizationId, org.id),
            eq(teamConversations.isDirect, false),
          ))
          .orderBy(teamConversations.name);
        return res.json(seeded);
      }

      const channels = existing.sort((a, b) => (a.name ?? "").localeCompare(b.name ?? ""));
      res.json(channels);
    } catch (error) {
      logger.error("Get channels error", error);
      Errors.internal(res, error);
    }
  });

  // POST /api/team-messaging/channels - Create a new named channel
  api.post("/api/team-messaging/channels", isAuthenticated, getOrCreateOrg, requireMessagingTier, async (req, res) => {
    try {
      const org = req.organization;
      const user = req.user;
      const userId = user?.id || user.id;

      const schema = z.object({
        name: z.string().min(1).max(80).transform(n => n.startsWith("#") ? n : `#${n}`),
      });
      const parsed = schema.safeParse(req.body);
      if (!parsed.success) {
        return Errors.badRequest(res, "Name is required", parsed.error.issues);
      }

      const { name } = parsed.data;

      // Check for duplicate channel name in org
      const [dupe] = await db
        .select()
        .from(teamConversations)
        .where(and(
          eq(teamConversations.organizationId, org.id),
          eq(teamConversations.isDirect, false),
          eq(teamConversations.name, name),
        ));
      if (dupe) {
        return sendError(res, 409, "CONFLICT", `Channel ${name} already exists`);
      }

      const [channel] = await db
        .insert(teamConversations)
        .values({
          organizationId: org.id,
          name,
          isDirect: false,
          createdBy: userId,
          participantIds: [userId],
          status: "active",
        })
        .returning();

      wsServer.broadcastToOrg(org.id, "channel.created", { channel });
      res.status(201).json(channel);
    } catch (error) {
      logger.error("Create channel error", error);
      Errors.internal(res, error);
    }
  });

  // POST /api/team-messaging/channels/:id/join - Join a channel
  api.post("/api/team-messaging/channels/:id/join", isAuthenticated, getOrCreateOrg, requireMessagingTier, async (req, res) => {
    try {
      const org = req.organization;
      const user = req.user;
      const userId = user?.id || user.id;
      const channelId = parseInt(routeParam(req.params.id), 10);

      const [channel] = await db
        .select()
        .from(teamConversations)
        .where(and(
          eq(teamConversations.id, channelId),
          eq(teamConversations.organizationId, org.id),
          eq(teamConversations.isDirect, false),
        ));
      if (!channel) return Errors.notFound(res, "Channel");

      const participants: string[] = Array.from(new Set([...(channel.participantIds ?? []), userId]));
      const [updated] = await db
        .update(teamConversations)
        .set({ participantIds: participants, updatedAt: clock.now() })
        .where(and(eq(teamConversations.id, channelId), eq(teamConversations.organizationId, org.id)))
        .returning();

      res.json(updated);
    } catch (error) {
      logger.error("Join channel error", error);
      Errors.internal(res, error);
    }
  });

}
