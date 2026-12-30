import type { Express, Response } from "express";
import { storage } from "./storage";
import { z } from "zod";
import { isAuthenticated } from "./auth";
import { getOrCreateOrg } from "./middleware/getOrCreateOrg";
import { usageMeteringService, creditService } from "./services/credits";
import { Errors, sendError } from "./utils/errors";
import { logger } from "./utils/logger";
import { getOrganizationId, type AuthenticatedRequest } from "./types/request";
import { routeParam } from "./utils/routeParams";
import { leadViewerForRequest } from "./utils/assignedLeadScope";
import { mayOpenRecord, mayRunOn } from "./services/recordsForViewer";

/** Some skills are given a whole marketing list or offer batch: everyone's leads at once. */
const NAMES_A_WHOLE_LIST = /"(?:list|batch)Id"\s*:/;

/** Answers, and says so, when someone limited to their assigned leads may not have this run. Nobody else is asked anything. */
async function refusedToRun(req: AuthenticatedRequest, res: Response, parameters: unknown): Promise<boolean> {
  const viewer = await leadViewerForRequest(req);
  if (!viewer.scope) return false;
  if (NAMES_A_WHOLE_LIST.test(JSON.stringify(parameters ?? null))) {
    Errors.forbidden(res, "This runs on a whole list of leads, and your access covers the leads assigned to you.");
    return true;
  }
  if (await mayRunOn(getOrganizationId(req), viewer, parameters)) return false;
  Errors.notFound(res, "Record");
  return true;
}

export function registerCoreAIRoutes(app: Express): void {
  const api = app;

  // CORE AI AGENTS
  // ============================================

  const agentTaskSchema = z.object({
    agentType: z.enum(["research", "deals", "communications", "operations"]),
    action: z.string(),
    parameters: z.record(z.string(), z.any()).optional(),
  });

  api.get("/api/agents", isAuthenticated, async (req, res) => {
    try {
      const { getAllAgentsInfo } = await import('./services/core-agents');
      res.json(getAllAgentsInfo());
    } catch (err) {
      logger.error("Get agents error", err);
      Errors.internal(res, err);
    }
  });

  api.get("/api/agents/skills", isAuthenticated, async (req, res) => {
    try {
      const { getAllSkills } = await import('./services/core-agents');
      res.json(getAllSkills());
    } catch (err) {
      logger.error("Get all skills error", err);
      Errors.internal(res, err);
    }
  });

  api.get("/api/agents/skills/:agentType", isAuthenticated, async (req, res) => {
    try {
      const { getAgentSkills } = await import('./services/core-agents');
      const agentType = routeParam(req.params.agentType) as any;
      const skills = getAgentSkills(agentType);
      
      if (!skills) {
        return Errors.notFound(res, "Agent type");
      }

      res.json(skills);
    } catch (err) {
      logger.error("Get agent skills error", err);
      Errors.internal(res, err);
    }
  });

  api.post("/api/agents/skills/:skillId/execute", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const user = req.user;
      const skillId = routeParam(req.params.skillId);
      const { params, agentType } = req.body;
      if (await refusedToRun(req, res, params)) return;
      
      const { executeAgentTask } = await import('./services/core-agents');
      
      const result = await executeAgentTask(agentType || "research", {
        action: "execute_skill",
        parameters: { skillId, params: params || {} },
        context: {
          organizationId: org.id,
          userId: user?.id,
          relatedLeadId: params?.leadId,
          relatedPropertyId: params?.propertyId,
          relatedDealId: params?.dealId,
        },
      });

      res.json(result);
    } catch (err) {
      logger.error("Execute skill error", err);
      Errors.internal(res, err);
    }
  });

  api.get("/api/agents/:type", isAuthenticated, async (req, res) => {
    try {
      const { getAgentInfo } = await import('./services/core-agents');
      const agentType = routeParam(req.params.type) as any;
      const info = getAgentInfo(agentType);
      
      if (!info) {
        return Errors.notFound(res, "Agent type");
      }

      res.json(info);
    } catch (err) {
      logger.error("Get agent error", err);
      Errors.internal(res, err);
    }
  });

  api.post("/api/agents/execute", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const user = req.user;
      
      const parseResult = agentTaskSchema.safeParse(req.body);
      if (!parseResult.success) {
        return Errors.badRequest(res, "Invalid request", parseResult.error.issues);
      }

      const { agentType, action, parameters } = parseResult.data;
      if (await refusedToRun(req, res, parameters)) return;
      const { executeAgentTask } = await import('./services/core-agents');
      
      const result = await executeAgentTask(agentType, {
        action,
        parameters: parameters || {},
        context: {
          organizationId: org.id,
          userId: user?.id,
          relatedLeadId: parameters?.leadId,
          relatedPropertyId: parameters?.propertyId,
          relatedDealId: parameters?.dealId,
        },
      });

      res.json(result);
    } catch (err) {
      logger.error("Agent execute error", err);
      Errors.internal(res, err);
    }
  });

  api.post("/api/agents/research/due-diligence", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const { propertyId } = req.body;

      if (!propertyId) {
        return Errors.badRequest(res, "propertyId is required");
      }
      if (!(await mayOpenRecord(org.id, await leadViewerForRequest(req), { propertyId }))) return Errors.notFound(res, "Property");

      const { executeAgentTask } = await import('./services/core-agents');
      const result = await executeAgentTask("research", {
        action: "run_due_diligence",
        parameters: { propertyId },
        context: { organizationId: org.id },
      });

      res.json(result);
    } catch (err) {
      logger.error("Due diligence error", err);
      Errors.internal(res, err);
    }
  });

  api.post("/api/agents/deals/generate-offer", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const { leadId, propertyId, offerPrice, terms } = req.body;
      if (!(await mayOpenRecord(org.id, await leadViewerForRequest(req), { propertyId }))) return Errors.notFound(res, "Property");

      const { executeAgentTask } = await import('./services/core-agents');
      const result = await executeAgentTask("deals", {
        action: "generate_offer",
        parameters: { leadId, propertyId, offerPrice, terms },
        context: { organizationId: org.id },
      });

      res.json(result);
    } catch (err) {
      logger.error("Generate offer error", err);
      Errors.internal(res, err);
    }
  });

  api.post("/api/agents/communications/compose", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const { type, leadId, purpose, tone, customDetails } = req.body;

      const { executeAgentTask } = await import('./services/core-agents');
      const action = type === "sms" ? "compose_sms" : "compose_email";
      
      const result = await executeAgentTask("communications", {
        action,
        parameters: { leadId, purpose, tone, customDetails },
        context: { organizationId: org.id },
      });

      res.json(result);
    } catch (err) {
      logger.error("Compose message error", err);
      Errors.internal(res, err);
    }
  });

  // Agent Memory & Feedback Endpoints
  api.post("/api/agents/feedback", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const user = req.user;
      const { agentTaskId, rating, helpful, feedback: feedbackText } = req.body;

      if (!agentTaskId || rating === undefined || helpful === undefined) {
        return Errors.badRequest(res, "agentTaskId, rating, and helpful are required");
      }

      if (rating < 1 || rating > 5) {
        return Errors.badRequest(res, "Rating must be between 1 and 5");
      }

      const agentTask = await storage.getAgentTask(org.id, agentTaskId);
      if (!agentTask) {
        return Errors.notFound(res, "Agent task");
      }

      const existingFeedback = await storage.getAgentFeedbackByTask(agentTaskId);
      if (existingFeedback) {
        return sendError(res, 409, "CONFLICT", "Feedback already submitted for this task");
      }

      const feedbackData = await storage.createAgentFeedback({
        organizationId: org.id,
        agentTaskId,
        userId: user?.id || "anonymous",
        rating,
        helpful,
        feedback: feedbackText || null,
      });

      res.json({ success: true, feedback: feedbackData });
    } catch (err) {
      logger.error("Submit feedback error", err);
      Errors.internal(res, err);
    }
  });

  api.get("/api/agents/memory/:agentType", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const agentType = routeParam(req.params.agentType);
      const limit = Math.min(100, parseInt(req.query.limit as string) || 50);

      const validTypes = ["research", "deals", "communications", "operations"];
      if (!validTypes.includes(agentType)) {
        return Errors.badRequest(res, "Invalid agent type");
      }

      const memories = await storage.getAgentMemories(org.id, agentType, limit);
      res.json({ memories, count: memories.length });
    } catch (err) {
      logger.error("Get agent memory error", err);
      Errors.internal(res, err);
    }
  });

  api.get("/api/agents/feedback/stats", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const agentType = req.query.agentType as string | undefined;

      const stats = await storage.getAgentFeedbackStats(org.id, agentType);
      res.json(stats);
    } catch (err) {
      logger.error("Get feedback stats error", err);
      Errors.internal(res, err);
    }
  });

  api.delete("/api/agents/memory/:id", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = (req as AuthenticatedRequest).organization;
      const memoryId = parseInt(routeParam(req.params.id));
      if (isNaN(memoryId)) {
        return Errors.badRequest(res, "Invalid memory ID");
      }

      // F-D39: storage method already accepts an optional org filter — pass it
      // so a customer can't delete another org's agent memories.
      await storage.deleteAgentMemory(memoryId, org.id);
      res.json({ success: true });
    } catch (err) {
      logger.error("Delete agent memory error", err);
      Errors.internal(res, err);
    }
  });

  // ──────────────────────────────────────────────
  // PAX OBSERVATIONS — proactive insight feed
  // ──────────────────────────────────────────────

  /**
   * GET /api/pax/observations
   * Returns recent, unread pax observations for the org.
   * Used by the sidebar notification badge and the insight feed.
   * Query params:
   *   limit  – max records (default 20)
   *   unread – if "true", return only status=detected entries (for badge count)
   */
  api.get("/api/pax/observations", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const limit = parseInt(req.query.limit as string) || 20;
      const unreadOnly = req.query.unread === "true";

      const { paxObserver } = await import('./services/paxObserver');
      const viewer = await leadViewerForRequest(req);

      if (unreadOnly) {
        const count = await paxObserver.getUnreadPassiveCount(org.id, viewer);
        return res.json({ count });
      }

      const observations = await paxObserver.getActiveObservations(org.id, limit, viewer);
      res.json({ observations });
    } catch (err) {
      logger.error("Pax observations error", err);
      Errors.internal(res, err);
    }
  });

  /**
   * POST /api/pax/observations/:id/acknowledge
   * Marks a specific observation as acknowledged (seen by user).
   */
  api.post("/api/pax/observations/:id/acknowledge", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const observationId = parseInt(routeParam(req.params.id));
      if (isNaN(observationId)) {
        return Errors.badRequest(res, "Invalid observation ID");
      }
      const { paxObserver } = await import('./services/paxObserver');
      const ok = await paxObserver.acknowledgeObservation(getOrganizationId(req as AuthenticatedRequest), observationId, await leadViewerForRequest(req));
      res.json({ success: ok });
    } catch (err) {
      logger.error("Acknowledge observation error", err);
      Errors.internal(res, err);
    }
  });

  /**
   * GET /api/pax/observations/:id/explain
   *
   * Lens 46 — customer-facing trust loop. Returns the reasoning, inputs,
   * alternatives Pax considered, and the model that produced the call.
   * Customers see *what Pax did for them* AND why — not just the outcome.
   * Scoped to the requester's org so customers can't read other orgs' rows.
   */
  api.get("/api/pax/observations/:id/explain", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const observationId = parseInt(routeParam(req.params.id));
      if (isNaN(observationId)) {
        return Errors.badRequest(res, "Invalid observation ID");
      }
      const org = req.organization;
      if (!org) return Errors.unauthorized(res);
      const { explainPaxObservation } = await import("./services/decisionExplanation");
      const explanation = await explainPaxObservation(observationId, org.id);
      if (!explanation) return Errors.notFound(res, "Observation");
      res.json(explanation);
    } catch (err) {
      logger.error("Explain observation error", err);
      Errors.internal(res, err);
    }
  });

  /**
   * POST /api/pax/observations/:id/dismiss
   * Dismisses an observation so it no longer appears.
   */
  api.post("/api/pax/observations/:id/dismiss", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const observationId = parseInt(routeParam(req.params.id));
      if (isNaN(observationId)) {
        return Errors.badRequest(res, "Invalid observation ID");
      }
      const { paxObserver } = await import('./services/paxObserver');
      const ok = await paxObserver.dismissObservation(getOrganizationId(req as AuthenticatedRequest), observationId);
      res.json({ success: ok });
    } catch (err) {
      logger.error("Dismiss observation error", err);
      Errors.internal(res, err);
    }
  });

  // Can THIS org's email and texts go out: the same two questions the senders
  // ask. It used to answer from RangeMeridian's own keys, un-awaited, so the
  // page was told nothing and said "not configured" to everyone.
  api.get("/api/integrations/status", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const [{ counterpartyEmailIdentityStatus }, { orgHasConnectedSmsIdentity }] = await Promise.all([
        import("./services/emailService"),
        import("./services/smsService"),
      ]);
      const [email, sms] = await Promise.all([
        counterpartyEmailIdentityStatus(org.id),
        orgHasConnectedSmsIdentity(org.id),
      ]);
      res.json({ email: email.canSend, sms });
    } catch (err) {
      logger.error("Integration status error", err);
      Errors.internal(res, err);
    }
  });

  api.post("/api/communications/send", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const { type, leadId, subject, content, template, variables } = req.body;
      
      if (!leadId || !type || !content) {
        return Errors.badRequest(res, "leadId, type, and content are required");
      }

      const lead = await storage.getLead(org.id, leadId);
      if (!lead) {
        return Errors.notFound(res, "Lead");
      }
      
      const { communicationsService } = await import('./services/communications');
      const result = await communicationsService.sendToLead({
        organizationId: org.id,
        leadId: lead.id,
        channel: type === 'email' ? 'email' : type === 'sms' ? 'sms' : 'both',
        subject,
        message: content,
      });
      
      res.json(result);
    } catch (err) {
      logger.error("Communications send error", err);
      Errors.internal(res, err);
    }
  });

  // ──────────────────────────────────────────────
  // NEGOTIATION COACHING (wires negotiationOrchestrator to the UI)
  // ──────────────────────────────────────────────

  // GET /api/ai/negotiation/counter-offer — what to offer, worked out from the land
  api.get("/api/ai/negotiation/counter-offer", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      // The asking price used to stand in for the land's value, and an invented
      // "motivated" seller set the percentage. No value, no offer.
      const landValue = Number(req.query.landValue);
      if (!Number.isFinite(landValue) || landValue <= 0) {
        return Errors.badRequest(res, "Add what the land is worth to work out an offer");
      }
      const { negotiationOrchestrator } = await import("./services/negotiationOrchestrator");
      const recommendation = negotiationOrchestrator.recommendOffer(
        {
          landValue,
          askingPrice: Number(req.query.askingPrice) || null,
          workNeeded: Number(req.query.workNeeded) || null,
          rules: req.organization?.underwritingDefaults?.landDeal,
        },
        { communicationStyle: "analytical", questions: [], mayBeInAHardSpot: false },
      );
      res.json(recommendation);
    } catch (err) {
      logger.error("Counter offer error", err);
      Errors.internal(res, err);
    }
  });

  // POST /api/ai/negotiation/analyze-seller — how a seller likes to talk, from messages
  api.post("/api/ai/negotiation/analyze-seller", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const { messages } = req.body;
      if (!messages || !Array.isArray(messages)) {
        return Errors.badRequest(res, "messages array is required");
      }

      const { negotiationOrchestrator } = await import("./services/negotiationOrchestrator");
      const { HARD_SPOT_ADVICE } = await import("./services/fairLandOffer");
      const profile = await negotiationOrchestrator.analyzeSellerPsychology(
        String(req.organization?.id ?? ""),
        messages
      );

      res.json({ ...profile, advice: profile.mayBeInAHardSpot ? HARD_SPOT_ADVICE : null });
    } catch (err) {
      logger.error("Analyze seller error", err);
      Errors.internal(res, err);
    }
  });

  // POST /api/ai/negotiation/script — a script for the offer the customer made
  api.post("/api/ai/negotiation/script", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const { sellerMessages } = req.body;
      const offerAmount = Number(req.body.offerAmount);
      if (!Number.isFinite(offerAmount) || offerAmount <= 0) {
        return Errors.badRequest(res, "Add an offer amount to this deal first");
      }

      const { negotiationOrchestrator } = await import("./services/negotiationOrchestrator");
      const { HARD_SPOT_ADVICE } = await import("./services/fairLandOffer");
      const orgId = String(req.organization?.id ?? "");
      const sellerProfile = Array.isArray(sellerMessages) && sellerMessages.length > 0
        ? await negotiationOrchestrator.analyzeSellerPsychology(orgId, sellerMessages)
        : { communicationStyle: "analytical" as const, questions: [], mayBeInAHardSpot: false };

      const script = await negotiationOrchestrator.generateNegotiationScript(orgId, offerAmount, sellerProfile);

      res.json({ script, advice: sellerProfile.mayBeInAHardSpot ? HARD_SPOT_ADVICE : null });
    } catch (err) {
      logger.error("Negotiation script error", err);
      Errors.internal(res, err);
    }
  });

  // ============================================

}
