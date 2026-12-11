/**
 * Sovereign Company Protocol — Integration Routes
 *
 * Phase A: Job Health API (founder visibility into background jobs)
 * Phase B: Event Mesh drain + WebSocket bridge
 * Phase D: Notification Dispatcher API
 * Phase E: Agent Collaboration endpoints
 */

import type { Express, Request, Response } from "express";
import type { AuthenticatedRequest } from "./types/request";
import { db } from "./db";
import { jobHealthLogs, agentChannelMessages, agentEvents } from "@shared/schema";
import { eq, desc, sql, and, gte, inArray } from "drizzle-orm";
import { wsServer } from "./websocket";
import { logger } from "./utils/logger";
import { Errors } from "./utils/errors";
import { clock } from "./utils/clock";
import { routeParam } from "./utils/routeParams";
import { isAuthenticated, requireFounder } from "./auth";
import { getOrCreateOrg } from "./middleware/getOrCreateOrg";

export function registerSovereignIntegrationRoutes(app: Express) {
  // ─── Phase A: Job Health ───────────────────────────────────────────────────

  /**
   * GET /api/founder/job-health — Recent job health logs
   */
  app.get("/api/founder/job-health", async (req: Request, res: Response) => {
    try {
      const logs = await db
        .select()
        .from(jobHealthLogs)
        .orderBy(desc(jobHealthLogs.runCompletedAt))
        .limit(200);
      res.json(logs);
    } catch (err) {
      // `res.json([])` until 2026-08-13, and this is the surface where that was
      // worst: an empty list on THIS endpoint reads as "no job has failed",
      // which is indistinguishable from "every job is fine". A total scheduler
      // or database outage rendered the same screen as perfect health, on the
      // console whose only purpose is telling the founder whether the jobs ran.
      Errors.internal(res, err);
    }
  });

  /**
   * POST /api/founder/job-health/trigger — Manually trigger a job
   */
  app.post("/api/founder/job-health/trigger", async (req: Request, res: Response) => {
    try {
      const { jobName } = req.body;
      if (!jobName) return Errors.badRequest(res, "jobName required");

      // Log that a manual trigger was requested
      await db.insert(jobHealthLogs).values({
        jobName: `manual:${jobName}`,
        runStartedAt: clock.now(),
        runCompletedAt: clock.now(),
        durationMs: 0,
        status: "manual_trigger",
      });

      res.json({ success: true, message: `Manual trigger logged for ${jobName}` });
    } catch (err) {
      logger.error("[job-health] Error triggering job", err instanceof Error ? err : undefined);
      Errors.internal(res, err);
    }
  });

  // ─── Phase D: Notification Preferences & Dispatch ──────────────────────────

  /**
   * GET /api/notifications/events — Available notification event types
   */
  app.get("/api/notifications/events", async (_req: Request, res: Response) => {
    res.json({
      events: [
        { id: "deal:discovered", label: "New Deal Found", category: "deals", defaultChannel: "in_app" },
        { id: "deal:closed", label: "Deal Closed", category: "deals", defaultChannel: "email" },
        { id: "agent:escalation", label: "Agent Escalation", category: "agents", defaultChannel: "sms" },
        { id: "agent:decision", label: "Agent Decision Made", category: "agents", defaultChannel: "in_app" },
        { id: "approval:requested", label: "Approval Needed", category: "approvals", defaultChannel: "sms" },
        { id: "job:failed", label: "Background Job Failed", category: "system", defaultChannel: "in_app" },
        { id: "revenue:milestone", label: "Revenue Milestone", category: "finance", defaultChannel: "email" },
        { id: "briefing:ready", label: "Daily Briefing Ready", category: "system", defaultChannel: "in_app" },
        { id: "agent:conflict", label: "Agent Conflict Unresolved", category: "agents", defaultChannel: "sms" },
        { id: "market:alert", label: "Market Alert", category: "intelligence", defaultChannel: "in_app" },
      ],
    });
  });

  // ─── Phase D: Notification API ───────────────────────────────────────────

  /**
   * GET /api/notifications/history — In-app notification history
   */
  app.get("/api/notifications/history", async (req: Request, res: Response) => {
    // Audit F-23-4: previously served notificationDispatcher.getNotifications(),
    // a process-global singleton holding EVERY org's dispatched notifications
    // with no org filter — any authenticated user saw all orgs' tray. Now
    // served from the org-scoped DB store (mounted behind isAuthenticated +
    // getOrCreateOrg at routes.ts, so req.organization/req.user are set).
    try {
      const areq = req as AuthenticatedRequest;
      const orgId = areq.organization?.id;
      const userId = areq.user?.id;
      // Refuse rather than answer "you have none". The route is mounted behind
      // isAuthenticated + getOrCreateOrg (see the note above), so this branch is
      // defensive — but an empty tray is a FACT about the customer's account,
      // and it must not be minted from a missing session.
      if (!orgId || !userId) return Errors.unauthorized(res);
      const { storage } = await import("./storage");
      const limit = parseInt(req.query.limit as string) || 50;
      const rows = await storage.getNotifications(orgId, String(userId), false);
      res.json(rows.slice(0, limit));
    } catch (err) {
      // Was `res.json([])` with the error swallowed entirely — not even logged.
      // A customer with unread notifications saw an empty inbox and had no way
      // to know the read had failed. Errors.internal logs and lets the client's
      // QueryErrorState offer a retry, which is what that component is for.
      Errors.internal(res, err);
    }
  });

  /**
   * GET /api/notifications/unread-count — Unread notification count
   */
  app.get("/api/notifications/unread-count", async (req: Request, res: Response) => {
    // Audit F-23-4 — org+user scoped, was the global singleton count.
    try {
      const areq = req as AuthenticatedRequest;
      const orgId = areq.organization?.id;
      const userId = areq.user?.id;
      if (!orgId || !userId) return Errors.unauthorized(res);
      const { storage } = await import("./storage");
      const count = await storage.getUnreadNotificationCount(orgId, String(userId));
      res.json({ count });
    } catch (err) {
      // Was `res.json({ count: 0 })`, error swallowed. Zero is a NUMBER a
      // customer reads off a badge: twelve unread notifications became none.
      Errors.internal(res, err);
    }
  });

  /**
   * POST /api/notifications/:id/read — Mark notification as read
   */
  app.post("/api/notifications/:id/read", async (req: Request, res: Response) => {
    // Audit F-23-4 — org-scoped write so a caller cannot flip another org's
    // notification by guessing its id. F-17-1 completeness pass — also
    // user-scoped, since notifications are per-user and a caller must not flip
    // a co-org user's notification either.
    try {
      const areq = req as AuthenticatedRequest;
      const orgId = areq.organization?.id;
      const userId = areq.user?.id;
      if (!orgId || !userId) return Errors.unauthorized(res);
      const id = parseInt(routeParam(req.params.id), 10);
      if (!Number.isFinite(id)) return Errors.badRequest(res, "Invalid notification id");
      const { storage } = await import("./storage");
      const updated = await storage.markNotificationRead(id, orgId, String(userId));
      res.json({ success: !!updated });
    } catch (err) {
      Errors.internal(res, err);
    }
  });

  /**
   * POST /api/notifications/test — Send a test notification (founder only)
   *
   * The `/api/notifications` mount in routes.ts is customer-reachable
   * (isAuthenticated + getOrCreateOrg), so the founder gate has to be on the
   * route itself. Pinned by notificationTestRouteFounderGate.test.ts.
   */
  app.post("/api/notifications/test", isAuthenticated, getOrCreateOrg, requireFounder, async (req: Request, res: Response) => {
    try {
      const { notificationDispatcher } = await import("./services/notificationDispatcher");
      await notificationDispatcher.dispatch({
        eventType: req.body.eventType ?? "briefing:ready",
        channel: "system:test",
        payload: { message: req.body.message ?? "This is a test notification" },
        priority: req.body.priority ?? 3,
        orgId: (req as AuthenticatedRequest).organization?.id,
      });
      res.json({ success: true });
    } catch (err) {
      Errors.internal(res, err);
    }
  });

  // ─── Phase E: Agent Collaboration ──────────────────────────────────────────

  /**
   * GET /api/founder/agent-collaboration/messages — Agent conversation history
   */
  app.get("/api/founder/agent-collaboration/messages", async (req: Request, res: Response) => {
    try {
      const limit = parseInt(req.query.limit as string) || 50;
      const messages = await db
        .select()
        .from(agentChannelMessages)
        .orderBy(desc(agentChannelMessages.createdAt))
        .limit(limit);
      res.json(messages);
    } catch (err) {
      // Was `res.json([])`: a failed read of the agent conversation history
      // rendered as "the agents have not spoken", which on a founder console is
      // the same inversion as the job-health one above.
      Errors.internal(res, err);
    }
  });

  /**
   * POST /api/founder/agent-collaboration/override — Founder override an agent decision
   */
  app.post("/api/founder/agent-collaboration/override", async (req: Request, res: Response) => {
    try {
      const { agentCodename, decision, reason, overrideAction } = req.body;
      if (!agentCodename || !overrideAction) {
        return Errors.badRequest(res, "agentCodename and overrideAction required");
      }

      // Log the override as an agent event. agent_events requires
      // organizationId + eventSource; agentCodename isn't a column.
      const { getFounderPrimaryOrgId } = await import("./services/founder");
      const [event] = await db.insert(agentEvents).values({
        organizationId: await getFounderPrimaryOrgId(),
        eventType: "founder_override",
        eventSource: "founder_action",
        payload: {
          agentCodename,
          originalDecision: decision,
          overrideAction,
          reason: reason ?? "Founder override",
          overriddenAt: clock.now().toISOString(),
        },
      }).returning();

      // Phase C: Broadcast override to WebSocket
      wsServer.broadcastFounderEvent("agent:override", {
        agent: agentCodename,
        action: overrideAction,
        reason,
      });

      res.json({ success: true, event });
    } catch (err) {
      logger.error("[collaboration] Error recording override", err instanceof Error ? err : undefined);
      Errors.internal(res, err);
    }
  });

  /**
   * POST /api/founder/agent-collaboration/delegate — Founder delegates task to agent
   */
  app.post("/api/founder/agent-collaboration/delegate", async (req: Request, res: Response) => {
    try {
      const { fromAgent, toAgent, task, context } = req.body;
      if (!toAgent || !task) {
        return Errors.badRequest(res, "toAgent and task required");
      }

      // Create delegation message. agent_channel_messages columns: fromAgent,
      // toChannel, subject, body, priority, data — there is no toAgent/content/
      // messageType/isRead column.
      const [message] = await db.insert(agentChannelMessages).values({
        fromAgent: fromAgent ?? "founder",
        toChannel: toAgent,
        subject: `Delegated: ${task}`,
        body: JSON.stringify({ task, context: context ?? {} }),
        data: { messageType: "delegation" },
        priority: "high",
      }).returning();

      // Also log as event — agent_events requires organizationId + eventSource.
      const { getFounderPrimaryOrgId: orgIdFn } = await import("./services/founder");
      await db.insert(agentEvents).values({
        organizationId: await orgIdFn(),
        eventType: "task_delegated",
        eventSource: "founder_action",
        payload: {
          agentCodename: toAgent,
          from: fromAgent ?? "founder",
          task,
          messageId: message.id,
        },
      });

      // Phase C: Broadcast delegation to WebSocket
      wsServer.broadcastFounderEvent("agent:delegation", {
        from: fromAgent ?? "founder",
        to: toAgent,
        task,
      });

      res.json({ success: true, message });
    } catch (err) {
      logger.error("[collaboration] Error delegating", err instanceof Error ? err : undefined);
      Errors.internal(res, err);
    }
  });

  /**
   * POST /api/founder/agent-collaboration/consensus — Start consensus vote
   */
  app.post("/api/founder/agent-collaboration/consensus", async (req: Request, res: Response) => {
    try {
      const { topic, options, participants } = req.body;
      if (!topic || !participants || !Array.isArray(participants)) {
        return Errors.badRequest(res, "topic and participants required");
      }

      // Create consensus event — agent_events requires organizationId + eventSource.
      const { getFounderPrimaryOrgId: orgIdFn2 } = await import("./services/founder");
      const [event] = await db.insert(agentEvents).values({
        organizationId: await orgIdFn2(),
        eventType: "consensus_started",
        eventSource: "system",
        payload: {
          agentCodename: "system",
          topic,
          options: options ?? ["approve", "reject"],
          participants,
          votes: {},
          startedAt: clock.now().toISOString(),
          status: "voting",
        },
      }).returning();

      // Notify each participant
      for (const agent of participants) {
        await db.insert(agentChannelMessages).values({
          fromAgent: "system",
          toChannel: agent,
          subject: `Vote requested: ${topic}`,
          body: JSON.stringify({ consensusId: event.id, topic, options }),
          data: { messageType: "consensus_request" },
          priority: "high",
        });
      }

      // Phase C: Broadcast consensus start to WebSocket
      wsServer.broadcastFounderEvent("agent:consensus_started", {
        topic,
        participants,
        consensusId: event.id,
      });

      res.json({ success: true, consensusId: event.id, event });
    } catch (err) {
      logger.error("[collaboration] Error starting consensus", err instanceof Error ? err : undefined);
      Errors.internal(res, err);
    }
  });
}
