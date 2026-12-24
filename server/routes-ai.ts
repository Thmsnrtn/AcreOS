import { effectiveTierFor } from "./services/effectiveTier";
import type { Express, Response } from "express";
import { z } from "zod";
import { insertAgentConfigSchema, type InsertScheduledTask } from "@shared/schema";
import { isAuthenticated, requireFounder } from "./auth";
import { isE2eTestTraffic } from "./auth/testAuth";
import { getOrCreateOrg } from "./middleware/getOrCreateOrg";
import { requirePermission } from "./utils/permissions";
import { checkUsageLimit } from "./services/usageLimits";
import { usageLimitGate, aiByokThresholdGate, refusePlanLimit } from "./middleware/usageLimitGate";
import { refusePaxCredits } from "./utils/firstRunRefusals";
import { paxTurnFunding, reservePaxTurn, settlePaxTurn, type PaxTurnCharge } from "./services/paxTurnFunding";
import { paxTurnScope } from "./services/paxTurnContext";
import { countPaxMessage, type PaxMessage } from "./services/paxMessageCount";
import { processChat, processChatStream, agentProfiles, getOrCreateConversation, ProviderCreditError, PaxAiPausedError } from "./ai/executive";
import { parsePaxPromptVersion } from "./ai/paxPromptVersions";
import { preparePaxAttachments } from "./ai/paxAttachments";
import { resolvePaxMentions } from "./ai/paxMentions";
import { isTranscriptionConfigured, transcribeAudio } from "./services/audioTranscription";
import { summariseCostSavings } from "./services/aiCostSavings";
import { computeNextPromptRun } from "./services/promptSchedule";
import { storage, db } from "./storage";
import { assignedLeadScopeForRequest, leadViewerForRequest } from "./utils/assignedLeadScope";
import { usersToSkip, type NoticeSubject } from "./services/noticeLeadScope";
import { mayOpenRecord } from "./services/recordsForViewer";
import { rowsInLeadScope } from "./storage/leadScope";
import { mayActOnNudge, openNudgesFor } from "./services/paxNudges";
import { promptTaskAsSeenBy, taskRunsAsSeenBy } from "./storage/agentWorkflowsRepo";
import { eq, sql, and } from "drizzle-orm";
import type { SubscriptionTier } from "./services/usageLimits";
import { aiLimiter } from "./middleware/rateLimit";
import { paxChatGuard } from "./middleware/expensiveEndpointGuard";
import { requirePaxDisclosure } from "./middleware/requirePaxDisclosure";
import { promptRedactionOf } from "./middleware/promptInjection";
import { Errors } from "./utils/errors";
import { isAiProviderConfigured } from "./services/aiRouter";
import { logger } from "./utils/logger";
import { createUploadMiddleware } from "./middleware/fileUploadSecurity";
import { getOrganizationId, getUserId, type AuthenticatedRequest } from "./types/request";
import { clock } from "./utils/clock";
import { routeParam } from "./utils/routeParams";

/** Did the input filter remove part of the customer's `message`? */
function inputRedactionFor(res: Response): { instructionProbe: boolean } | null {
  const r = promptRedactionOf(res);
  return r && r.fields.includes("message") ? { instructionProbe: r.instructionProbe } : null;
}

/**
 * Word a pre-call screener refusal for the customer (reason + safe
 * alternative). Never throws: a failure here falls back to a plain refusal,
 * because the request is refused either way.
 */
async function paxRefusalFor(
  organizationId: number,
  immutableNumber: number | null,
  promptText: string,
): Promise<{ kind: string; message: string }> {
  try {
    const [{ customerRefusalMessage }, { countContactableLeadsForPax }] = await Promise.all([
      import("./services/paxRefusalCopy"),
      import("./services/paxAccountReads"),
    ]);
    return await customerRefusalMessage(
      organizationId,
      { immutableNumber, promptText },
      { countContactableLeads: countContactableLeadsForPax },
    );
  } catch (err) {
    logger.warn("[AI Chat] refusal wording failed — sending the plain refusal", err instanceof Error ? err : undefined);
    return {
      kind: "generic",
      message: "I can't help with that request as asked. Tell me what you're trying to get done and I'll suggest a way I can help.",
    };
  }
}

/** 503 in the standard shape: no platform AI provider is configured. */
function refuseNoAiProvider(res: Response): void {
  Errors.serviceUnavailable(
    res,
    "Pax isn't available: no AI provider is configured on this deployment. Nothing was sent or charged.",
  );
}

/** Daily AI cost ceiling exhausted (2026-07 cost audit): a friendly 429, never a 500. */
function refusePaxPaused(res: Response, error: PaxAiPausedError): void {
  Errors.limitExceeded(res, { error: "pax_ai_paused", message: error.message, scope: error.scope });
}

export function registerAIRoutes(app: Express): void {
  const api = app;

  // AI AGENTS
  // ============================================
  
  api.get("/api/agents/configs", isAuthenticated, getOrCreateOrg, async (req, res) => {
    const org = req.organization;
    const configs = await storage.getAgentConfigs(org.id);
    res.json(configs);
  });
  
  api.post("/api/agents/configs", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const input = insertAgentConfigSchema.parse({ ...req.body, organizationId: org.id });
      const config = await storage.createAgentConfig(input);
      res.status(201).json(config);
    } catch (err) {
      if (err instanceof z.ZodError) {
        return Errors.badRequest(res, err.issues[0].message);
      }
      throw err;
    }
  });

  // GET/POST /api/agents/tasks are GONE (customer autonomy clarity program,
  // 2026-09-02, founder decision 7): the customer "Tasks / Deploy" lane was a
  // dead-letter queue — rows it created were escalated by the processor and
  // nothing a customer could reach ever cleared them — with an invented
  // "$0.02 per task" price. The founder readers of agent_tasks stay (the
  // table has other live writers); nothing customer-facing writes it now.

  // Background agent statuses for the founder's agent console. FOUNDER-ONLY:
  // agent_runs holds AcreOS's own background jobs, not one org's rows.
  api.get("/api/agents/status", isAuthenticated, getOrCreateOrg, requireFounder, async (req, res) => {
    try {
      const statuses = await storage.getAgentStatuses();
      res.json(statuses);
    } catch (error) {
      Errors.internal(res, error);
    }
  });
  
  // ============================================
  // CONVERSATIONS (Buyer Communication)
  // ============================================
  
  api.get("/api/conversations", isAuthenticated, getOrCreateOrg, async (req, res) => {
    const org = req.organization;
    const filters: { leadId?: number; channel?: string } = {};
    if (req.query.leadId) {
      filters.leadId = Number(req.query.leadId);
    }
    if (req.query.channel && typeof req.query.channel === 'string') {
      filters.channel = req.query.channel;
    }
    const conversations = await rowsInLeadScope(org.id, await assignedLeadScopeForRequest(req), await storage.getConversations(org.id, filters), (c) => c.leadId);
    res.json(conversations);
  });
  
  api.get("/api/conversations/:id/messages", isAuthenticated, getOrCreateOrg, async (req, res) => {
    const org = req.organization;
    const conversationId = Number(routeParam(req.params.id));
    // F-D31 IDOR fix: gate messages by conversation ownership so a user can't
    // read another org's chat by guessing the conversation id.
    const conv = await storage.getConversation(org.id, conversationId);
    if (!conv || !(await mayOpenRecord(org.id, await leadViewerForRequest(req), { leadId: conv.leadId }))) return Errors.notFound(res, "Conversation");
    const messages = await storage.getMessages(conversationId);
    res.json(messages);
  });

  // 2026-05-26 — mobile Inbox tab triage. Accepts a status patch
  // ("closed" | "active" | "escalated") with the same IDOR gating as
  // GET /:id/messages. No storage helper; inline drizzle keeps the
  // patch path small and obvious.
  api.patch("/api/conversations/:id", isAuthenticated, getOrCreateOrg, async (req: any, res) => {
    const org = req.organization;
    const conversationId = Number(routeParam(req.params.id));
    const conv = await storage.getConversation(org.id, conversationId);
    if (!conv || !(await mayOpenRecord(org.id, await leadViewerForRequest(req), { leadId: conv.leadId }))) return Errors.notFound(res, "Conversation");

    const allowedStatuses = new Set(["active", "closed", "escalated"]);
    const nextStatus = typeof req.body?.status === "string" ? req.body.status : null;
    if (!nextStatus || !allowedStatuses.has(nextStatus)) {
      return Errors.badRequest(res, "status must be one of: active, closed, escalated");
    }

    try {
      const { db } = await import("./db");
      const { conversations } = await import("@shared/schema");
      const { eq, and } = await import("drizzle-orm");
      const [updated] = await db
        .update(conversations)
        .set({ status: nextStatus })
        .where(and(eq(conversations.id, conversationId), eq(conversations.organizationId, org.id)))
        .returning();
      if (!updated) return Errors.notFound(res, "Conversation");
      res.json(updated);
    } catch (err) {
      return Errors.internal(res, err);
    }
  });
  
  // ============================================
  // AI COMMAND CENTER
  // ============================================
  
  // Get available AI agents
  api.get("/api/ai/agents", isAuthenticated, async (req, res) => {
    res.json(Object.values(agentProfiles));
  });
  
  // Get conversation history — the signed-in person's own. A Pax conversation
  // is private to whoever had it, for owners too: every route below passes the
  // organization AND the person to storage, and someone else's conversation id
  // answers exactly like one that does not exist (paxChatsArePrivate.realdb).
  api.get("/api/ai/conversations", isAuthenticated, getOrCreateOrg, async (req, res) => {
    const org = req.organization;
    const q = (req.query.q as string | undefined)?.trim();
    res.json(await storage.getAiConversations(org.id, getUserId(req), q || undefined));
  });
  
  // Get a specific conversation with messages
  api.get("/api/ai/conversations/:id", isAuthenticated, getOrCreateOrg, async (req, res) => {
    const org = req.organization;
    const userId = getUserId(req);
    const conversationId = parseInt(routeParam(req.params.id));
    const conversation = await storage.getAiConversation(org.id, userId, conversationId);
    
    if (!conversation) {
      return Errors.notFound(res, "Conversation");
    }
    
    const messages = await storage.getAiMessages(org.id, userId, conversationId);
    res.json({ conversation, messages });
  });
  
  // Get messages for a conversation (lightweight, for session restore)
  api.get("/api/ai/conversations/:id/messages", isAuthenticated, getOrCreateOrg, async (req, res) => {
    const org = req.organization;
    const userId = getUserId(req);
    const conversationId = parseInt(routeParam(req.params.id));
    const limit = Math.min(parseInt((req.query.limit as string) ?? "20"), 50);

    const conversation = await storage.getAiConversation(org.id, userId, conversationId);
    if (!conversation) {
      return Errors.notFound(res, "Conversation");
    }

    const allMessages = await storage.getAiMessages(org.id, userId, conversationId);
    const messages = allMessages.slice(-limit);

    res.json({
      conversationId,
      title: conversation.title,
      updatedAt: conversation.updatedAt,
      messages,
    });
  });

  // Create new conversation
  const createConversationSchema = z.object({
    agentRole: z.string().optional().default("executive"),
  });

  api.post("/api/ai/conversations", isAuthenticated, getOrCreateOrg, async (req, res) => {
    const org = req.organization;
    const user = req.user;
    const userId = user?.id || user.id;
    const parsed = createConversationSchema.safeParse(req.body);
    if (!parsed.success) {
      return Errors.validationFailed(res, parsed.error.issues);
    }
    const { agentRole } = parsed.data;
    
    const conversation = await storage.createAiConversation({
      organizationId: org.id,
      userId,
      title: "New Conversation",
      agentRole
    });
    
    res.status(201).json(conversation);
  });
  
  // Send a message (non-streaming)
  // Constrain agentRole to the valid AgentRole keys so it satisfies
  // processChat/processChatStream's typed `agentRole` option. Old client
  // bundles sent "assistant" (never a profile key) — normalize it to the
  // executive profile instead of 422ing every send (WS1, 2026-07-07).
  const agentRoleEnum = z.preprocess(
    (v) => (v === "assistant" ? "executive" : v),
    z.enum(
      Object.keys(agentProfiles) as [keyof typeof agentProfiles, ...(keyof typeof agentProfiles)[]]
    ),
  );

  const aiChatSchema = z.object({
    message: z.string().min(1, "Message is required"),
    conversationId: z.number().int().optional(),
    agentRole: agentRoleEnum.optional(),
    propertyId: z.union([z.number(), z.string()]).optional(),
  });

  api.post("/api/ai/chat", isAuthenticated, getOrCreateOrg, aiLimiter, requirePaxDisclosure, paxChatGuard, usageLimitGate("ai_requests"), aiByokThresholdGate({ creditsFundTurn: true }), paxTurnScope(), async (req, res) => {
    // STR-016: step tags let us see in Fly logs exactly which pre-processing
    // dependency failed when the handler 500s. Non-essential side effects
    // (counting the message, recordUsage) are wrapped so they can't block the user's
    // response.
    let step: string = "init";
    let paxCharge: PaxTurnCharge | null = null;
    let paxMessage: PaxMessage | null = null;
    try {
      step = "parse";
      const org = req.organization;
      const user = req.user;
      const userId = user?.id || user.id;
      const parsed = aiChatSchema.safeParse(req.body);
      if (!parsed.success) {
        return Errors.validationFailed(res, parsed.error.issues);
      }
      const { message, conversationId, agentRole, propertyId } = parsed.data;

      // No AI provider configured → a clear 503, BEFORE any side effect (the
      // usage counter, the stored user message). It was a 500: the provider
      // selector's typed NoAIProviderError was re-wrapped as a plain Error.
      if (!isAiProviderConfigured()) return refuseNoAiProvider(res);

      step = "usage_limit";
      // E2E test traffic is exempt from the ai_requests cap (usageLimitGate
      // skips it upstream; this inline re-check honours the same exemption —
      // isE2eTestTraffic, server/auth/testAuth.ts — so the CJ fixture
      // identity is not refused here either).
      const e2eExempt = isE2eTestTraffic(req);
      const usageCheck = await checkUsageLimit(org.id, "ai_requests");
      if (!usageCheck.allowed && !e2eExempt) {
        return refusePlanLimit(res, usageCheck);
      }

      // Counted now, taken back below if nothing is delivered (founder ruling
      // 24). E2E turns write no usage event: the monthly cap counts exactly
      // these rows, and fixture traffic is exempt from it.
      step = "count_message";
      const counted = await countPaxMessage(org.id, { usage: usageCheck, exempt: e2eExempt });
      if (!counted.ok) return refusePlanLimit(res, counted.usage);
      paxMessage = counted.message;

      step = "credit_check";
      // Credit pre-check for AI chat. If credit/rate lookup throws, fail open
      // rather than 500 — founders, trial users, and insufficient-credit cases
      // should never be surfaced as a server crash.
      // Who pays for this turn (founder decision 2026-10-12): an included turn
      // on a paid plan, and a BYOK turn, never wait on purchased credits.
      const paxLane = await paxTurnFunding(org.id, { gate: res.locals.aiTurnGate, usage: usageCheck });
      // The credit lane's charge is taken HERE, atomically, before any AI
      // call — concurrent turns cannot all ride one balance — and settled
      // after: a refund if the turn is not delivered. Past the allowance a
      // balance-paid turn runs on the platform key (founder decision
      // 2026-10-17). Included, own-key and founder turns take nothing.
      const reservation = await reservePaxTurn(org.id, paxLane, { description: "AI Chat Request x1", markTurn: true });
      if (!reservation.ok) {
        await paxMessage.settle("no credits for the turn");
        return refusePaxCredits(res, {
          ...reservation.refusal,
          subscriptionTier: effectiveTierFor(org),
          // Undefined when the gate failed open — the tier table decides then.
          byokAvailable: res.locals.aiTurnGate?.byokAvailable as boolean | undefined,
        });
      }
      paxCharge = reservation.charge;

      step = "constitutional_check";
      // Beatrice P1 — customer-side constitutional pre-call gate. The
      // founder dispatch + chat paths already call this; the customer Pax
      // path was missing it, leaving a prompt-injection vector. Fail-open
      // on transient errors (matches founder-side behaviour). Hard-block
      // surfaces a 403 with the violated immutable.
      try {
        const { checkPromptAgainstConstitution } = await import(
          "./services/solene/preCallConstitutionalChecker"
        );
        const guard = await checkPromptAgainstConstitution({
          agentRole: "pax-customer",
          promptText: message,
        });
        if (!guard.allowed) {
          // The screener's decision stands; what changes is that the customer
          // reads WHY and what Pax can do instead, as Pax's reply — not a bare
          // "refused by the constitutional pre-call check".
          const refusal = await paxRefusalFor(org.id, guard.immutableNumber ?? null, message);
          await paxMessage.settle("refused before the model was asked");
          if (paxCharge) await settlePaxTurn(paxCharge, { delivered: false, reason: "constitutional refusal" });
          paxCharge = null;
          return res.json({
            response: refusal.message,
            refused: true,
            refusal: { kind: refusal.kind, immutableNumber: guard.immutableNumber ?? null },
            conversationId: conversationId ?? null,
          });
        }
      } catch (err) {
        logger.warn(
          "[AI Chat] constitutional checker errored — allowing call",
          err instanceof Error ? err : undefined,
        );
      }

      step = "process_chat";
      // P1-41: ops fall-back via `?paxPrompt=v2`. Default v3 (one-line
      // headline + ≤3 bullets shape).
      const paxPromptVersion = parsePaxPromptVersion(req.query.paxPrompt);
      const result = await processChat(message, org, userId, {
        conversationId,
        agentRole,
        propertyId: propertyId ? Number(propertyId) : undefined,
        paxPromptVersion,
        inputRedaction: inputRedactionFor(res),
        // Same E2E identification as the usage-cap re-check above: the
        // cost-ceiling seam exempts this traffic too (aiCostCeiling.ts).
        e2eTestTraffic: e2eExempt,
      });

      // An empty answer with nothing done is a failed one: not counted, not
      // charged, and said so. If the caller hung up, the answer is still in
      // the conversation, so it counts.
      if (!result.noAnswer) paxMessage.received(result.response);
      await paxMessage.settle("empty answer");
      if (!paxMessage.delivered) {
        if (paxCharge) await settlePaxTurn(paxCharge, { delivered: false, reason: "empty answer" });
        paxCharge = null;
        return Errors.serviceUnavailable(res, "Pax couldn't produce an answer this time. Try again.");
      }

      step = "record_usage";
      // The charge was taken before the turn; this writes the usage record.
      // settlePaxTurn logs and counts a failure — never silent.
      if (paxCharge) {
        await settlePaxTurn(paxCharge, {
          delivered: true,
          metadata: {
            conversationId,
            agentRole,
            provider: result.provider || "openai",
            model: result.model || "gpt-4o",
            estimatedCost: result.estimatedCost,
            promptTokens: result.promptTokens,
            completionTokens: result.completionTokens,
          },
        });
        paxCharge = null;
      }

      res.json(result);
    } catch (error: any) {
      // The turn was not delivered: return a charge taken for it.
      await paxMessage?.settle(`error at ${step}`);
      if (paxCharge) await settlePaxTurn(paxCharge, { delivered: false, reason: `error at ${step}` });
      if (error instanceof ProviderCreditError) {
        logger.error(`[AI Chat] provider out of credits at step=${step}`, error);
        // AcreOS's PROVIDER account is out of credits — a dependency outage,
        // not the customer's balance. It was a 402, which the client renders
        // as "Insufficient credits." to a customer who has plenty.
        return Errors.serviceUnavailable(
          res,
          "The AI provider is temporarily out of credits. We've been notified — please try again shortly.",
        );
      }
      if (error instanceof PaxAiPausedError) {
        return refusePaxPaused(res, error);
      }
      logger.error(`AI Chat error at step=${step}`, error instanceof Error ? error : undefined);
      Errors.internal(res, error);
    }
  });
  
  // Send a message (streaming)
  const aiChatStreamSchema = z.object({
    message: z.string().min(1, "Message is required"),
    conversationId: z.number().int().optional(),
    agentRole: agentRoleEnum.optional(),
    files: z.array(z.object({
      name: z.string(),
      content: z.string(),
      // A browser reports no type for a file it does not recognise.
      mimeType: z.string().optional(),
    })).optional(),
    propertyId: z.union([z.number(), z.string()]).optional(),
    mentionedEntities: z.array(z.object({
      type: z.string(),
      id: z.union([z.number(), z.string()]),
      name: z.string().optional(),
    })).optional(),
    activeProjectId: z.number().int().optional(),
    // NO modelOverride. It used to be a z.enum of raw model ids here, and it
    // was two defects at once. (1) The client sends
    // `fast|balanced|powerful|reasoning|claude`; the two sets did not
    // intersect at all, so every non-"Auto" selection failed this safeParse
    // and the customer got a 422 and no answer — persisted to localStorage,
    // so it kept failing. (2) Whatever survived went to
    // `ai/executive.ts`'s resolution chain AHEAD of the tier ceiling and its
    // soft-cap downgrade, i.e. a customer-settable field outranking the margin
    // guard. Six of the seven ids named here were also names no provider in
    // this system serves, which is how it stayed invisible: nobody could reach
    // the path that would have 404'd. Removed 2026-08-19 (owner decision
    // OD-7). Auto routes per turn — that is the product.
  });

  api.post("/api/ai/chat/stream", isAuthenticated, getOrCreateOrg, aiLimiter, requirePaxDisclosure, paxChatGuard, usageLimitGate("ai_requests"), aiByokThresholdGate({ creditsFundTurn: true }), paxTurnScope(), async (req, res) => {
    // STR-016: mirror the resilience pattern from /api/ai/chat.
    let step: string = "init";
    let paxCharge: PaxTurnCharge | null = null;
    let paxMessage: PaxMessage | null = null;
    try {
      step = "parse";
      const org = req.organization;
      const user = req.user;
      const userId = user?.id || user.id;
      const parsed = aiChatStreamSchema.safeParse(req.body);
      if (!parsed.success) {
        return Errors.validationFailed(res, parsed.error.issues);
      }
      const { message, conversationId, agentRole, files, propertyId: streamPropertyId, mentionedEntities, activeProjectId } = parsed.data;

      // Same pre-flight as /api/ai/chat — and here it is the only point a
      // status code can still say so: once the SSE headers go out, every
      // failure is a 200 with an error event.
      if (!isAiProviderConfigured()) return refuseNoAiProvider(res);

      // Read the attachments before anything is counted or charged: a file
      // Pax cannot read is refused in words, not sent as garbage.
      step = "attachments";
      const attachments = await preparePaxAttachments(files ?? [], { pictures: true });
      if (!attachments.ok) return Errors.unprocessable(res, attachments.message);
      const resolvedMentions = await resolvePaxMentions(org.id, mentionedEntities);

      step = "usage_limit";
      // E2E exemption parity with /api/ai/chat (see there): the inline
      // re-check does not refuse E2E-identified traffic at the cap.
      const e2eExempt = isE2eTestTraffic(req);
      const usageCheck = await checkUsageLimit(org.id, "ai_requests");
      if (!usageCheck.allowed && !e2eExempt) {
        return refusePlanLimit(res, usageCheck);
      }

      // Counted now, taken back below if nothing is delivered (founder ruling
      // 24). E2E turns write no usage event: the monthly cap counts exactly
      // these rows, and fixture traffic is exempt from it.
      step = "count_message";
      const counted = await countPaxMessage(org.id, { usage: usageCheck, exempt: e2eExempt });
      if (!counted.ok) return refusePlanLimit(res, counted.usage);
      paxMessage = counted.message;

      step = "credit_check";
      // Who pays for this turn (founder decision 2026-10-12) — parity with
      // /api/ai/chat: included and BYOK turns never wait on purchased credits.
      const paxLane = await paxTurnFunding(org.id, { gate: res.locals.aiTurnGate, usage: usageCheck });
      // The credit lane's charge is taken HERE, atomically, before any AI
      // call — concurrent turns cannot all ride one balance — and settled
      // after: a refund if the turn is not delivered. Past the allowance a
      // balance-paid turn runs on the platform key (founder decision
      // 2026-10-17). Included, own-key and founder turns take nothing.
      const reservation = await reservePaxTurn(org.id, paxLane, { description: "AI Chat Request x1", markTurn: true });
      if (!reservation.ok) {
        await paxMessage.settle("no credits for the turn");
        return refusePaxCredits(res, {
          ...reservation.refusal,
          subscriptionTier: effectiveTierFor(org),
          // Undefined when the gate failed open — the tier table decides then.
          byokAvailable: res.locals.aiTurnGate?.byokAvailable as boolean | undefined,
        });
      }
      paxCharge = reservation.charge;

      step = "constitutional_check";
      // Beatrice P1 — customer-side constitutional pre-call gate (parity
      // with the non-streaming /api/ai/chat path above). On hard-block we
      // emit a single SSE error event then close the stream.
      try {
        const { checkPromptAgainstConstitution } = await import(
          "./services/solene/preCallConstitutionalChecker"
        );
        const guard = await checkPromptAgainstConstitution({
          agentRole: "pax-customer",
          promptText: message,
        });
        if (!guard.allowed) {
          // Delivered as an ordinary Pax reply. The old `event: error` frame
          // carried no `type`, so the chat client (which reads only `data:`
          // lines with a `type`) dropped it and showed "How can I help?" —
          // the refusal never reached the customer at all.
          const refusal = await paxRefusalFor(org.id, guard.immutableNumber ?? null, message);
          await paxMessage.settle("refused before the model was asked");
          if (paxCharge) await settlePaxTurn(paxCharge, { delivered: false, reason: "constitutional refusal" });
          paxCharge = null;
          res.setHeader("Content-Type", "text/event-stream");
          res.setHeader("Cache-Control", "no-cache");
          res.setHeader("Connection", "keep-alive");
          res.write(`data: ${JSON.stringify({ type: "content", content: refusal.message })}\n\n`);
          res.write(
            `data: ${JSON.stringify({
              type: "done",
              refused: true,
              refusal: { kind: refusal.kind, immutableNumber: guard.immutableNumber ?? null },
            })}\n\n`,
          );
          res.end();
          return;
        }
      } catch (err) {
        logger.warn(
          "[AI Chat Stream] constitutional checker errored — allowing call",
          err instanceof Error ? err : undefined,
        );
      }

      step = "stream_start";

      // Set up SSE
      res.setHeader("Content-Type", "text/event-stream");
      res.setHeader("Cache-Control", "no-cache");
      res.setHeader("Connection", "keep-alive");
      
      // CANCELLATION REACHES THE AGENT, not just the socket.
      //
      // The Stop button aborts the client's fetch reader. Without this the
      // server never learned: every `res.write` below became a silent no-op on
      // the dead socket while the generator ran to completion — more model
      // calls, more spend, and more executeTool invocations. The approval
      // kernel gates five send/payment tools; create_deal, update_deal,
      // update_lead_status, create_property, draft_offer, remember_fact and
      // trigger_zapier / trigger_make are not among them, and a fired Zapier
      // automation is not recallable. Someone who pressed Stop because they
      // saw Pax about to do the wrong thing watched it happen (2026-09-04).
      //
      // It listens on `res`: the REQUEST closes as soon as its body has been
      // read, before this line runs, so `req.on("close")` never heard a Stop
      // (2026-12-22). `res` "close" also fires on a NORMAL end, so the abort is
      // conditional on the response not having finished — otherwise every
      // successful turn would abort itself on the way out.
      const controller = new AbortController();
      res.on("close", () => {
        if (!res.writableEnded) controller.abort();
      });
      if (res.destroyed) controller.abort();

      const streamPaxPromptVersion = parsePaxPromptVersion(req.query.paxPrompt);
      const stream = processChatStream(message, org, userId, {
        signal: controller.signal,
        conversationId,
        agentRole,
        files: attachments.files,
        propertyId: streamPropertyId ? Number(streamPropertyId) : undefined,
        mentionedEntities: resolvedMentions,
        activeProjectId: activeProjectId ? Number(activeProjectId) : undefined,
        paxPromptVersion: streamPaxPromptVersion,
        inputRedaction: inputRedactionFor(res),
        // E2E cost-ceiling exemption parity with /api/ai/chat (see there).
        e2eTestTraffic: e2eExempt,
      });
      
      let streamCompleted = false;
      let streamProvider: string | undefined;
      let streamModel: string | undefined;
      let streamEstimatedCost: number | undefined;
      let streamPromptTokens: number | undefined;
      let streamCompletionTokens: number | undefined;
      for await (const event of stream) {
        // Breaking here calls the generator's `return()`, which is the second
        // half of the stop: the signal ends the current turn's work and this
        // ends the iteration rather than writing into a socket nobody holds.
        if (controller.signal.aborted) break;
        // Settled before "done" goes out: the page re-reads its count on it.
        if (event.type === "done") await paxMessage.settle("empty answer");
        res.write(`data: ${JSON.stringify(event)}\n\n`);
        paxMessage.sent(event);
        if ((event as any).type === "done") {
          streamCompleted = true;
          streamProvider = (event as any).provider;
          streamModel = (event as any).model;
          streamEstimatedCost = (event as any).estimatedCost;
          streamPromptTokens = (event as any).promptTokens;
          streamCompletionTokens = (event as any).completionTokens;
        }
      }
      
      // Settle the reserved charge: a completed stream is delivered (usage
      // recorded); a stopped or incomplete one is refunded, as before it was
      // simply not charged.
      await paxMessage.settle(controller.signal.aborted ? "stopped before any answer" : "stream ended without an answer");
      if (paxCharge) {
        await settlePaxTurn(paxCharge, streamCompleted && paxMessage.delivered
          ? {
              delivered: true,
              metadata: {
                conversationId,
                agentRole,
                provider: streamProvider || "openai",
                model: streamModel || "gpt-4o",
                estimatedCost: streamEstimatedCost,
                promptTokens: streamPromptTokens,
                completionTokens: streamCompletionTokens,
              },
            }
          : { delivered: false, reason: "stream did not complete" });
        paxCharge = null;
      }
      
      res.end();
    } catch (error: any) {
      // Not delivered (cancelled or failed): return a charge taken for it.
      await paxMessage?.settle("stream error or cancel");
      if (paxCharge) await settlePaxTurn(paxCharge, { delivered: false, reason: "stream error or cancel" });
      // A cancelled turn is not a failure. The provider SDK throws on abort,
      // and logging that as "AI Stream error" would bury real ones under every
      // Stop press — and writing to the socket the customer just closed is
      // pointless besides.
      const isAbort =
        error?.name === "AbortError" ||
        error?.name === "APIUserAbortError" ||
        res.writableEnded ||
        !res.writable;
      if (isAbort) {
        logger.info("[AI Stream] turn cancelled by the client");
        if (!res.writableEnded) res.end();
        return;
      }
      logger.error(`AI Stream error at step=${step}`, error instanceof Error ? error : undefined);
      const providerOutOfCredits =
        "The AI provider is temporarily out of credits. We've been notified — please try again shortly.";
      if (!res.headersSent) {
        // Nothing has gone out yet: an ordinary refusal, as /api/ai/chat gives.
        res.removeHeader("Content-Type");
        if (error instanceof PaxAiPausedError) {
          return refusePaxPaused(res, error);
        }
        if (error instanceof ProviderCreditError) return Errors.serviceUnavailable(res, providerOutOfCredits);
        return Errors.internal(res, error);
      }
      const reason =
        error instanceof PaxAiPausedError
          ? error.message
          : error instanceof ProviderCreditError
            ? providerOutOfCredits
            : "Something went wrong on our side and Pax couldn't finish this answer. Please try again.";
      res.write(`data: ${JSON.stringify({ type: "error", error: reason })}\n\n`);
      res.end();
    }
  });
  
  // Delete a conversation
  api.delete("/api/ai/conversations/:id", isAuthenticated, getOrCreateOrg, async (req, res) => {
    const org = req.organization;
    const conversationId = parseInt(routeParam(req.params.id));
    const deleted = await storage.deleteAiConversation(org.id, getUserId(req), conversationId);
    if (!deleted) {
      return Errors.notFound(res, "Conversation");
    }
    res.json({ success: true });
  });

  // PATCH /api/ai/conversations/:id/project — set active project for conversation
  const setConversationProjectSchema = z.object({
    projectId: z.number().int().positive().nullable().optional(),
  });

  api.patch("/api/ai/conversations/:id/project", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const conversationId = parseInt(routeParam(req.params.id));
      const userId = getUserId(req);
      const conversation = await storage.getAiConversation(org.id, userId, conversationId);
      if (!conversation) {
        return Errors.notFound(res, "Conversation");
      }
      const parsed = setConversationProjectSchema.safeParse(req.body);
      if (!parsed.success) {
        return Errors.validationFailed(res, parsed.error.issues);
      }
      const { projectId } = parsed.data;
      await storage.setConversationProject(org.id, userId, conversationId, projectId ?? null);
      res.json({ success: true });
    } catch (err) {
      Errors.internal(res, err);
    }
  });

  // ============================================
  // KNOWLEDGE BASE ROUTES
  // ============================================

  api.get("/api/ai/knowledge", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const files = await storage.getKnowledgeFiles(org.id);
      res.json(files);
    } catch (err) {
      Errors.internal(res, err);
    }
  });

  const knowledgeUploadSchema = z.object({
    name: z.string().min(1, "File name is required"),
    content: z.string().min(1, "Content is required"),
    mimeType: z.string(),
    sizeBytes: z.number().int().min(0).optional(),
  });

  api.post("/api/ai/knowledge", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const userId = req.user?.id ?? "unknown";
      const parsed = knowledgeUploadSchema.safeParse(req.body);
      if (!parsed.success) {
        return Errors.validationFailed(res, parsed.error.issues);
      }
      const { name, content, mimeType, sizeBytes } = parsed.data;

      // Check limit
      const existing = await storage.getKnowledgeFiles(org.id);
      if (existing.length >= 8) {
        return Errors.badRequest(res, "Knowledge base file limit (8) reached.");
      }

      const prepared = await preparePaxAttachments([{ name, content, mimeType }], { pictures: false });
      if (!prepared.ok) return Errors.unprocessable(res, prepared.message);

      // Extract text from base64 content via executive helper
      const { formatFileContentFromBase64 } = await import("./ai/executive");
      let extractedContent = await formatFileContentFromBase64(prepared.files[0]);
      // Cap at 6000 chars
      if (extractedContent.length > 6000) extractedContent = extractedContent.slice(0, 6000) + "\n[truncated]";

      const file = await storage.createKnowledgeFile({
        organizationId: org.id,
        name,
        description: null,
        mimeType,
        sizeBytes: sizeBytes ?? 0,
        extractedContent,
        uploadedBy: userId,
        isActive: true,
      });
      res.json(file);
    } catch (err) {
      Errors.internal(res, err);
    }
  });

  const updateKnowledgeSchema = z.object({
    isActive: z.boolean().optional(),
    description: z.string().nullable().optional(),
  });

  api.patch("/api/ai/knowledge/:id", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const parsed = updateKnowledgeSchema.safeParse(req.body);
      if (!parsed.success) {
        return Errors.validationFailed(res, parsed.error.issues);
      }
      const { isActive, description } = parsed.data;
      // F-D31 IDOR fix: thread org.id so the storage layer's WHERE clause
      // refuses to update a file owned by a different org.
      await storage.updateKnowledgeFile(parseInt(routeParam(req.params.id)), { isActive, description: description ?? undefined }, org.id);
      res.json({ success: true });
    } catch (err) {
      Errors.internal(res, err);
    }
  });

  api.delete("/api/ai/knowledge/:id", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      // F-D31 IDOR fix.
      await storage.deleteKnowledgeFile(parseInt(routeParam(req.params.id)), org.id);
      res.json({ success: true });
    } catch (err) {
      Errors.internal(res, err);
    }
  });

  // ============================================
  // ENTITY SEARCH (@ mentions)
  // ============================================

  api.get("/api/ai/search-entities", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const q = (req.query.q as string) ?? "";
      const type = (req.query.type as string) ?? "all";
      const limit = parseInt((req.query.limit as string) ?? "6");
      if (!q) return res.json([]);
      const results = await storage.searchPaxEntities(org.id, q, type, limit, await assignedLeadScopeForRequest(req));
      res.json(results);
    } catch (err) {
      Errors.internal(res, err);
    }
  });

  // ============================================
  // PROJECT ROUTES
  // ============================================

  api.get("/api/ai/projects", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      res.json(await storage.getPaxProjects(org.id));
    } catch (err) {
      Errors.internal(res, err);
    }
  });

  const createProjectSchema = z.object({
    name: z.string().min(1, "name is required"),
    description: z.string().optional(),
    entityType: z.string().optional(),
    entityId: z.union([z.number(), z.string()]).optional(),
  });

  api.post("/api/ai/projects", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const userId = req.user?.id ?? "unknown";
      const parsed = createProjectSchema.safeParse(req.body);
      if (!parsed.success) {
        return Errors.validationFailed(res, parsed.error.issues);
      }
      const { name, description, entityType, entityId } = parsed.data;
      const proj = await storage.createPaxProject({
        organizationId: org.id,
        userId,
        name,
        description,
        entityType,
        entityId: entityId != null ? Number(entityId) : undefined,
      });
      res.json(proj);
    } catch (err) {
      Errors.internal(res, err);
    }
  });

  const updateProjectSchema = z.object({
    name: z.string().min(1).optional(),
    description: z.string().nullable().optional(),
    isActive: z.boolean().optional(),
  });

  api.patch("/api/ai/projects/:id", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const parsed = updateProjectSchema.safeParse(req.body);
      if (!parsed.success) {
        return Errors.validationFailed(res, parsed.error.issues);
      }
      const { name, description, isActive } = parsed.data;
      // F-D31 IDOR fix.
      await storage.updatePaxProject(parseInt(routeParam(req.params.id)), { name, description: description ?? undefined, isActive }, org.id);
      res.json({ success: true });
    } catch (err) {
      Errors.internal(res, err);
    }
  });

  api.delete("/api/ai/projects/:id", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      // F-D31 IDOR fix.
      await storage.deletePaxProject(parseInt(routeParam(req.params.id)), org.id);
      res.json({ success: true });
    } catch (err) {
      Errors.internal(res, err);
    }
  });

  api.get("/api/ai/projects/:id/files", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const projectId = parseInt(routeParam(req.params.id));
      // F-D31 IDOR fix: verify project belongs to this org before listing files.
      const project = await storage.getPaxProject(org.id, projectId);
      if (!project || project.organizationId !== org.id) {
        return Errors.notFound(res, "Project");
      }
      res.json(await storage.getPaxProjectFiles(org.id, projectId));
    } catch (err) {
      Errors.internal(res, err);
    }
  });

  const projectFileUploadSchema = z.object({
    fileName: z.string().min(1, "fileName is required"),
    content: z.string().min(1, "content is required"),
    mimeType: z.string(),
    sizeBytes: z.number().int().min(0).optional(),
  });

  api.post("/api/ai/projects/:id/files", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const userId = req.user?.id ?? "unknown";
      const projectId = parseInt(routeParam(req.params.id));
      // F-D31 IDOR fix: refuse to write a file into another org's project.
      const project = await storage.getPaxProject(org.id, projectId);
      if (!project || project.organizationId !== org.id) {
        return Errors.notFound(res, "Project");
      }
      const parsed = projectFileUploadSchema.safeParse(req.body);
      if (!parsed.success) {
        return Errors.validationFailed(res, parsed.error.issues);
      }
      const { fileName, content, mimeType, sizeBytes } = parsed.data;

      const prepared = await preparePaxAttachments([{ name: fileName, content, mimeType }], { pictures: false });
      if (!prepared.ok) return Errors.unprocessable(res, prepared.message);

      const { formatFileContentFromBase64 } = await import("./ai/executive");
      let extractedContent = await formatFileContentFromBase64(prepared.files[0]);
      if (extractedContent.length > 8000) extractedContent = extractedContent.slice(0, 8000) + "\n[truncated]";

      const file = await storage.createPaxProjectFile(org.id, { projectId, fileName, mimeType, sizeBytes: sizeBytes ?? 0, extractedContent, uploadedBy: userId });
      res.json(file);
    } catch (err) {
      Errors.internal(res, err);
    }
  });

  api.delete("/api/ai/projects/:id/files/:fileId", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const projectId = parseInt(routeParam(req.params.id));
      // F-D31 IDOR fix: verify the parent project belongs to this org before
      // deleting any child file (file id alone wouldn't reveal ownership).
      const project = await storage.getPaxProject(org.id, projectId);
      if (!project || project.organizationId !== org.id) {
        return Errors.notFound(res, "Project");
      }
      // The org predicate goes to the DELETE itself (storage.deletePaxProjectFile
      // proves project ownership inside the statement) — verifying the parent
      // project here constrains the URL's project id, not the file's.
      const deleted = await storage.deletePaxProjectFile(org.id, projectId, parseInt(routeParam(req.params.fileId)));
      if (!deleted) {
        return Errors.notFound(res, "File");
      }
      res.json({ success: true });
    } catch (err) {
      Errors.internal(res, err);
    }
  });

  // ============================================
  // SCHEDULED TASK ROUTES
  // (K8-2 / FQ-3 PR 2: these read and write CANONICAL scheduled_tasks rows
  // of type 'pax_prompt' through the Pax-shaped view in agentWorkflowsRepo —
  // URLs and response shapes are the retired Pax store's, unchanged.)
  // ============================================

  api.get("/api/ai/scheduled-tasks/pending-results", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const since = req.query.since ? new Date(req.query.since as string) : new Date(clock.nowMs() - 24 * 60 * 60 * 1000);
      // "Your scheduled prompt finished": the person's own prompts only — each
      // one links to a conversation, and a conversation is private.
      const userId = getUserId(req);
      const results = (await storage.getPaxPendingPromptResults(org.id, since)).filter((t) => t.userId === userId);
      res.json(results.map((t) => ({ id: t.id, name: t.name, lastRunAt: t.lastRunAt, lastRunConversationId: t.lastRunConversationId })));
    } catch (err) {
      Errors.internal(res, err);
    }
  });

  api.get("/api/ai/scheduled-tasks", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      // The retired Pax store's list read createdAt ASC — preserved.
      // The team sees which prompts run and when; what Pax ANSWERED is in the
      // conversation of the person who scheduled it, so only they get it here.
      const userId = getUserId(req);
      res.json((await storage.getPaxPromptTaskViews(org.id, "asc")).map((v) => promptTaskAsSeenBy(v, userId)));
    } catch (err) {
      Errors.internal(res, err);
    }
  });

  const createScheduledTaskSchema = z.object({
    name: z.string().min(1, "name is required"),
    prompt: z.string().min(1, "prompt is required"),
    schedule: z.string().min(1, "schedule is required"),
    timezone: z.string().optional(),
  });

  api.post("/api/ai/scheduled-tasks", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const userId = req.user?.id ?? "unknown";
      const parsed = createScheduledTaskSchema.safeParse(req.body);
      if (!parsed.success) {
        return Errors.validationFailed(res, parsed.error.issues);
      }
      const { name, prompt, schedule, timezone } = parsed.data;

      const tz = timezone ?? "America/New_York";
      const nextRunAt = computeNextPromptRun(schedule, tz);

      const created = await storage.createScheduledTask({
        organizationId: org.id,
        name,
        type: "pax_prompt",
        config: { prompt, userId, timezone: tz, agentRole: "executive" },
        schedule,
        nextRunAt,
        status: "active",
      });
      const views = await storage.getPaxPromptTaskViews(org.id);
      res.json(views.find((v) => v.id === created.id) ?? created);
    } catch (err) {
      Errors.internal(res, err);
    }
  });

  const updateScheduledTaskSchema = z.object({
    isActive: z.boolean().optional(),
    schedule: z.string().optional(),
    timezone: z.string().optional(),
  });

  api.patch("/api/ai/scheduled-tasks/:id", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const parsed = updateScheduledTaskSchema.safeParse(req.body);
      if (!parsed.success) {
        return Errors.validationFailed(res, parsed.error.issues);
      }
      const { isActive, schedule, timezone } = parsed.data;
      const taskId = parseInt(routeParam(req.params.id));
      // F-D31 IDOR fix (org-scoped fetch; only the org's own pax_prompt
      // tasks are patchable through this Pax-shaped route).
      const existing = await storage.getScheduledTaskByOrg(org.id, taskId);
      if (existing && existing.type === "pax_prompt") {
        const updates: Partial<InsertScheduledTask> = {};
        if (isActive !== undefined) updates.status = isActive ? "active" : "paused";
        if (schedule) {
          updates.schedule = schedule;
          // The Pax store never persisted a PATCHed timezone — it only
          // fed the next-run recompute. Preserved.
          updates.nextRunAt = computeNextPromptRun(schedule, timezone ?? "America/New_York");
        }
        await storage.updateScheduledTask(taskId, updates, org.id);
      }
      res.json({ success: true });
    } catch (err) {
      Errors.internal(res, err);
    }
  });

  api.delete("/api/ai/scheduled-tasks/:id", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const taskId = parseInt(routeParam(req.params.id));
      // F-D31 IDOR fix (org-scoped; only pax_prompt tasks delete here).
      const existing = await storage.getScheduledTaskByOrg(org.id, taskId);
      if (existing && existing.type === "pax_prompt") {
        // Also withdraws the assignment's still-pending asks (RW-P3 slice 1).
        await storage.deleteScheduledTask(taskId, org.id, { byUserId: req.user?.id ?? null });
      }
      res.json({ success: true });
    } catch (err) {
      Errors.internal(res, err);
    }
  });

  api.post("/api/ai/scheduled-tasks/:id/run-now", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const taskId = parseInt(routeParam(req.params.id));
      const task = await storage.getScheduledTaskByOrg(org.id, taskId);
      if (!task || task.type !== "pax_prompt") return Errors.notFound(res, "Task");
      // FQ-3 PR 2 behaviour note: run-now now goes through the canonical
      // runner, so it refuses a paused task and honours the org Pax pause
      // (recorded as a skipped_paused run) — the retired Pax executor
      // bypassed both. The response is { success: true } after the run
      // either way, as before.
      const { taskRunnerService } = await import("./services/task-runner");
      await taskRunnerService.runTask(task.id);
      res.json({ success: true });
    } catch (err) {
      Errors.internal(res, err);
    }
  });

  // ============================================
  // MESSAGE RATING
  // ============================================

  const messageRatingSchema = z.object({
    rating: z.union([z.literal(1), z.literal(-1)], { message: "rating must be 1 or -1" }),
  });

  api.patch("/api/ai/messages/:id/rating", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const parsed = messageRatingSchema.safeParse(req.body);
      if (!parsed.success) {
        return Errors.validationFailed(res, parsed.error.issues);
      }
      const { rating } = parsed.data;
      const msgId = parseInt(routeParam(req.params.id));
      const org = req.organization;
      const { aiMessages, aiConversations } = await import("@shared/schema");
      const { eq: _eq, and: _and, inArray: _inArray } = await import("drizzle-orm");

      // `aiMessages` has no organizationId of its own — it belongs to an org
      // through `conversationId -> aiConversations.organizationId`. This used to
      // be `where(eq(aiMessages.id, msgId))` with no org predicate at all, so
      // ANY authenticated user could rate ANY organization's assistant message
      // by passing its id: a cross-tenant WRITE into another tenant's
      // conversation, from a thumbs-up button.
      //
      // The tenancy gate never saw it because check-org-scoped-fetch walks
      // server/storage* and server/services/** — routes are outside its
      // population, and this route touches `db` directly rather than going
      // through a storage method.
      const scopedToOrg = _and(
        _eq(aiMessages.id, msgId),
        _inArray(
          aiMessages.conversationId,
          db.select({ id: aiConversations.id })
            .from(aiConversations)
            // The rater's own conversation: a chat is private to its person.
            .where(_and(_eq(aiConversations.organizationId, org.id), _eq(aiConversations.userId, getUserId(req)))),
        ),
      );
      const updated = await db.update(aiMessages).set({ rating }).where(scopedToOrg).returning({ id: aiMessages.id });
      if (updated.length === 0) {
        return Errors.notFound(res, "Message");
      }
      // Async learning ingestion (non-blocking)
      process.nextTick(async () => {
        try {
          const { paxLearningService } = await import("./services/paxLearning");
          if (paxLearningService.learnFromRating) {
            await paxLearningService.learnFromRating(msgId, rating);
          }
        } catch {}
      });
      res.json({ success: true });
    } catch (err) {
      Errors.internal(res, err);
    }
  });

  // ============================================
  // CONVERSATION EXPORT
  // ============================================

  api.get("/api/ai/conversations/:id/export", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const convId = parseInt(routeParam(req.params.id));
      const format = (req.query.format as string) || "markdown";
      const userId = getUserId(req);
      const conv = await storage.getAiConversation(org.id, userId, convId);
      if (!conv) return Errors.notFound(res, "Conversation");
      const messages = await storage.getAiMessages(org.id, userId, convId);
      // Build Markdown
      const md = [
        `# ${conv.title}`,
        `_Exported ${clock.now().toLocaleDateString()} · Agent: ${conv.agentRole}_`,
        "",
        ...messages.map(m => {
          const roleLabel = m.role === "user" ? "**You**" : "**Pax**";
          const toolLine = (m.toolCalls as any[])?.length
            ? `\n> _Tools used: ${(m.toolCalls as any[]).map((t: any) => t.name).join(", ")}_\n`
            : "";
          return `${roleLabel}\n\n${m.content}${toolLine}\n\n---`;
        })
      ].join("\n");

      if (format === "pdf") {
        const PDFDocument = (await import("pdfkit")).default;
        res.setHeader("Content-Type", "application/pdf");
        res.setHeader("Content-Disposition", `attachment; filename="pax-conversation-${convId}.pdf"`);
        const doc = new PDFDocument({ margin: 50 });
        doc.pipe(res);
        doc.fontSize(18).text(conv.title, { underline: true });
        doc.fontSize(10).fillColor("gray").text(`Exported ${clock.now().toLocaleDateString()} · Agent: ${conv.agentRole}`);
        doc.moveDown();
        for (const m of messages) {
          doc.fontSize(11).fillColor(m.role === "user" ? "#1a56db" : "#111827").text(m.role === "user" ? "You:" : "Pax:", { continued: false });
          doc.fontSize(10).fillColor("#374151").text(m.content?.slice(0, 2000) || "", { lineGap: 2 });
          doc.moveDown(0.5);
        }
        doc.end();
      } else {
        res.setHeader("Content-Type", "text/markdown");
        res.setHeader("Content-Disposition", `attachment; filename="pax-conversation-${convId}.md"`);
        res.send(md);
      }
    } catch (err) {
      Errors.internal(res, err);
    }
  });

  // ============================================
  // PAX NUDGES (Proactive Ambient Intelligence)
  // ============================================

  api.get("/api/ai/nudges", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      res.json(await openNudgesFor(req.organization.id, await leadViewerForRequest(req)));
    } catch (err) {
      Errors.internal(res, err);
    }
  });

  api.post("/api/ai/nudges/:id/dismiss", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const { paxNudges } = await import("@shared/schema");
      const { eq: _eq, and: _and } = await import("drizzle-orm");
      const nudgeId = parseInt(routeParam(req.params.id));
      const orgId = getOrganizationId(req as AuthenticatedRequest);
      if (!(await mayActOnNudge(orgId, await leadViewerForRequest(req), nudgeId))) return res.json({ success: true });
      // Tenant-scoped: keyed on id alone, this dismissed any organization's
      // nudge — a caller could silence every other tenant's Pax nudges by
      // walking the id space (2026-09-04).
      await db
        .update(paxNudges)
        .set({ dismissedAt: clock.now() })
        .where(
          _and(
            _eq(paxNudges.id, nudgeId),
            _eq(paxNudges.organizationId, orgId),
          ),
        );
      res.json({ success: true });
    } catch (err) {
      Errors.internal(res, err);
    }
  });

  // /api/founder/ai/telemetry and /api/founder/ai/stats are registered in
  // routes-admin.ts with the canonical isFounderAdmin guard. The duplicates
  // that previously lived here had a broken check (compared userId to the
  // literal string "founder") and took priority because registerAIRoutes
  // runs before registerAdminRoutes.

  // ============================================
  // PAX CONNECTORS
  // ============================================

  // GET /api/ai/connectors — list all connectors + per-org connection status
  api.get("/api/ai/connectors", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const { CONNECTOR_REGISTRY } = await import("./services/connectors/registry");
      const instances = await storage.getPaxConnectors(org.id);
      const instanceMap = new Map(instances.map(i => [i.connectorId, i]));
      const result = CONNECTOR_REGISTRY.map(def => ({
        ...def,
        instance: instanceMap.get(def.id) ?? null,
      }));
      res.json(result);
    } catch (err) {
      Errors.internal(res, err);
    }
  });

  // POST /api/ai/connectors/:id/connect — save credentials and mark connected
  const connectConnectorSchema = z.object({
    credentials: z.record(z.string(), z.unknown()).optional(),
    settings: z.record(z.string(), z.unknown()).optional(),
  });

  api.post("/api/ai/connectors/:id/connect", isAuthenticated, getOrCreateOrg, requirePermission("canAccessSettings"), async (req, res) => {
    try {
      const org = req.organization;
      const connectorId = routeParam(req.params.id);
      const parsed = connectConnectorSchema.safeParse(req.body);
      if (!parsed.success) {
        return Errors.validationFailed(res, parsed.error.issues);
      }
      const { credentials, settings } = parsed.data;
      const { getConnector, credentialRefusal } = await import("./services/connectors/registry");
      const def = getConnector(connectorId);
      if (!def) return Errors.notFound(res, "Connector");

      // Refuse to bank a secret we cannot use. Three catalog entries —
      // docusign, quickbooks, dropbox — declare tools that are implemented
      // nowhere in this repository. Until 2026-08-20 this route accepted their
      // credentials anyway, encrypted them, stored them and answered
      // `status: "connected"`, so a customer could hand over their DocuSign or
      // QuickBooks secrets and be told the integration was live. Taking custody
      // of a third-party credential AcreOS has no code to use is responsibility
      // assumed for nothing, and it is the customer who carries the loss if it
      // leaks.
      if (def.availability === "planned") {
        return Errors.badRequest(
          res,
          `${def.name} is not implemented yet, so AcreOS will not take your credentials for it. ` +
            "The catalog lists it because it is intended, not because it is available.",
          { connectorId, availability: "planned" },
        );
      }

      // Refuse empty or missing credentials. This route used to store `{}`
      // (or nothing) and answer `status: "connected"`, so the panel said
      // "Pax can now use this integration" about a connector holding no key.
      const refusal = credentialRefusal(def, credentials);
      if (refusal) {
        return Errors.badRequest(res, refusal.reason, { connectorId, missing: refusal.missing });
      }

      const { encryptCredentials } = await import("./services/fieldEncryption");
      const credentialsEncrypted = encryptCredentials(JSON.stringify(credentials), org.id);
      const instance = await storage.upsertPaxConnector(org.id, connectorId, {
        status: "connected",
        credentialsEncrypted,
        settings,
      });
      res.json({ success: true, instance: { ...instance, credentialsEncrypted: undefined } });
    } catch (err) {
      Errors.internal(res, err);
    }
  });

  // POST /api/ai/connectors/:id/test — test the connection
  api.post("/api/ai/connectors/:id/test", isAuthenticated, getOrCreateOrg, requirePermission("canAccessSettings"), async (req, res) => {
    try {
      const org = req.organization;
      const connectorId = routeParam(req.params.id);
      const instance = await storage.getPaxConnector(org.id, connectorId);
      if (!instance || instance.status !== "connected") {
        return Errors.badRequest(res, "Connector not connected");
      }
      // This does NOT test connectivity, and until 2026-08-20 it said it did:
      // the comment read "attempt to load credentials" and the body loaded
      // nothing, called nothing, and returned `success: true`. A green
      // connection test that never contacted the provider is worse than no
      // test — it is the answer a customer relies on when their integration is
      // silently broken.
      //
      // There is no per-connector adapter to probe with yet (see
      // CONNECTOR_REGISTRY.availability), so the honest answer is that AcreOS
      // cannot verify this. The attempt is still recorded, because "when did we
      // last look" is true and useful; what is not returned is a verdict.
      const { getConnector } = await import("./services/connectors/registry");
      const def = getConnector(connectorId);
      await storage.upsertPaxConnector(org.id, connectorId, {
        lastTestedAt: clock.now(),
      });
      res.json({
        success: false,
        verified: false,
        testedAt: clock.now(),
        message:
          `AcreOS cannot verify the ${def?.name ?? connectorId} connection: there is no ` +
          "adapter behind this connector to call, so a reachability check would be " +
          "reporting on nothing. Stored credentials are unchanged.",
      });
    } catch (err) {
      Errors.internal(res, err);
    }
  });

  // DELETE /api/ai/connectors/:id — disconnect and remove credentials
  api.delete("/api/ai/connectors/:id", isAuthenticated, getOrCreateOrg, requirePermission("canAccessSettings"), async (req, res) => {
    try {
      const org = req.organization;
      await storage.deletePaxConnector(org.id, routeParam(req.params.id));
      res.json({ success: true });
    } catch (err) {
      Errors.internal(res, err);
    }
  });

  // GET /api/ai/cost-savings - Get AI cost savings summary
  api.get("/api/ai/cost-savings", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;

      // Pricing, the counterfactual and the refusal rules all live in
      // services/aiCostSavings.ts — a pure function over the rows, so the money
      // arithmetic on this customer-facing surface is testable without mounting
      // a router. It replaced a SECOND cost table declared inline here (four
      // hardcoded blended rates, two keyed on model ids no provider serves) and
      // an `AVG_TOKENS_PER_CALL = 1000` fallback that priced calls carrying no
      // evidence at all.
      // Get ai_chat usage records for this month
      const startOfMonth = clock.now();
      startOfMonth.setDate(1);
      startOfMonth.setHours(0, 0, 0, 0);
      
      const { usageRecords } = await import("@shared/schema");
      const records = await db
        .select()
        .from(usageRecords)
        .where(
          and(
            eq(usageRecords.organizationId, org.id),
            eq(usageRecords.actionType, "ai_chat"),
            sql`${usageRecords.createdAt} >= ${startOfMonth}`
          )
        );
      
      const summary = summariseCostSavings(
        records.map((r) => ({ quantity: r.quantity, metadata: r.metadata as never })),
      );

      res.json({
        ...summary,
        monthStart: startOfMonth.toISOString(),
      });
    } catch (error) {
      logger.error("AI Cost Savings error", error instanceof Error ? error : undefined);
      Errors.internal(res, error);
    }
  });

  // ============================================
  // EXECUTIVE ASSISTANT (UNIFIED AI INTERFACE)
  // ============================================

  api.get("/api/assistant/skills", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const user = req.user;
      const isFounder = user?.id === 'founder' || org?.stripeCustomerId?.includes('founder');
      const tier: SubscriptionTier = effectiveTierFor(org);
      
      const { getAvailableActions, SKILL_ACTIONS } = await import('./services/skill-permissions');
      const { insights, actions, lockedActions } = getAvailableActions(tier, isFounder);
      
      res.json({
        tier,
        isFounder,
        insights,
        actions,
        lockedActions,
        allActions: SKILL_ACTIONS,
      });
    } catch (err) {
      Errors.internal(res, err);
    }
  });

  const checkPermissionSchema = z.object({
    actionId: z.string().min(1, "actionId is required"),
  });

  api.post("/api/assistant/check-permission", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const user = req.user;
      const parsed = checkPermissionSchema.safeParse(req.body);
      if (!parsed.success) {
        return Errors.validationFailed(res, parsed.error.issues);
      }
      const { actionId } = parsed.data;
      
      const isFounder = user?.id === 'founder' || org?.stripeCustomerId?.includes('founder');
      const tier: SubscriptionTier = effectiveTierFor(org);
      
      const { checkSkillPermission } = await import('./services/skill-permissions');
      const result = checkSkillPermission(actionId, tier, isFounder);
      
      res.json(result);
    } catch (err) {
      Errors.internal(res, err);
    }
  });

  const classifyIntentSchema = z.object({
    message: z.string().min(1, "message is required"),
  });

  api.post("/api/assistant/classify-intent", isAuthenticated, async (req, res) => {
    try {
      const parsed = classifyIntentSchema.safeParse(req.body);
      if (!parsed.success) {
        return Errors.validationFailed(res, parsed.error.issues);
      }
      const { message } = parsed.data;
      const { classifyIntentSimple } = await import('./services/intent-router');
      const intent = classifyIntentSimple(message);
      res.json(intent);
    } catch (err) {
      Errors.internal(res, err);
    }
  });

  const assistantExecuteSchema = z.object({
    message: z.string().min(1, "message is required"),
    useAIClassification: z.boolean().optional(),
    useTrialToken: z.boolean().optional(),
  });

  api.post("/api/assistant/execute", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const user = req.user;
      const parsed = assistantExecuteSchema.safeParse(req.body);
      if (!parsed.success) {
        return Errors.validationFailed(res, parsed.error.issues);
      }
      const { message, useAIClassification, useTrialToken } = parsed.data;

      const { classifyIntentSimple, classifyIntentWithAI } = await import('./services/intent-router');
      const { executeAgentTask } = await import('./services/core-agents');
      const { checkSkillPermission, mapIntentToAction, checkTrialTokenEligibility } = await import('./services/skill-permissions');

      const intent = useAIClassification 
        ? await classifyIntentWithAI(message)
        : classifyIntentSimple(message);

      const isFounder = user?.id === 'founder' || org?.stripeCustomerId?.includes('founder');
      const tier: SubscriptionTier = effectiveTierFor(org);
      const trialTokens = await storage.getTrialTokens(org.id);
      
      // Permission check for gated actions
      const actionId = mapIntentToAction(intent.action);
      let usedTrialToken = false;
      
      if (actionId) {
        const permissionCheck = checkSkillPermission(actionId, tier, isFounder, trialTokens);
        
        if (!permissionCheck.allowed) {
          // Action is gated - check if user wants to use a trial token
          if (useTrialToken) {
            const eligibility = checkTrialTokenEligibility(actionId, tier, trialTokens);
            if (!eligibility.eligible) {
              return Errors.forbidden(res, eligibility.reason);
            }
            
            // Attempt to consume a trial token atomically
            const consumption = await storage.consumeTrialToken(org.id);
            if (!consumption.success) {
              return Errors.forbidden(res, "No trial tokens available");
            }
            
            // Trial token consumed successfully - action is now allowed
            usedTrialToken = true;
          } else {
            // No trial token requested - deny access
            return Errors.forbidden(res, permissionCheck.reason);
          }
        }
        // If permissionCheck.allowed is true, action proceeds normally
      }

      const result = await executeAgentTask(intent.agentType, {
        action: intent.action,
        parameters: { ...intent.extractedParams, userMessage: message },
        context: {
          organizationId: org.id,
          userId: user?.id,
        },
      });

      // Get updated trial token count
      const remainingTokens = await storage.getTrialTokens(org.id);

      res.json({
        intent,
        result,
        skill: intent.skillLabel,
        trialTokensRemaining: remainingTokens,
        usedTrialToken,
      });
    } catch (err) {
      logger.error("Assistant execute error", err instanceof Error ? err : undefined);
      Errors.internal(res, err);
    }
  });

  api.get("/api/assistant/suggestions", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const user = req.user;
      const isFounder = user?.id === 'founder' || org?.stripeCustomerId?.includes('founder');
      const tier: SubscriptionTier = effectiveTierFor(org);
      const trialTokens = await storage.getTrialTokens(org.id);
      
      const { getAvailableActions } = await import('./services/skill-permissions');
      const { insights, actions } = getAvailableActions(tier, isFounder);
      
      const suggestions = [
        { label: "Analyze a property", skill: "Research & Intelligence", actionId: "analyze_property", category: "insight" },
        { label: "Check environmental risks", skill: "Research & Intelligence", actionId: "lookup_environmental", category: "insight" },
        { label: "Get market analysis", skill: "Research & Intelligence", actionId: "market_analysis", category: "insight" },
        { label: "Calculate investment ROI", skill: "Deals & Acquisition", actionId: "investment_calculator", category: "insight" },
        { label: "Find comparable sales", skill: "Deals & Acquisition", actionId: "comp_analysis", category: "insight" },
        { label: "Score this deal", skill: "Deals & Acquisition", actionId: "deal_scoring", category: "insight" },
        { label: "Run due diligence report", skill: "Research & Intelligence", actionId: "run_due_diligence", category: "action", requiredTier: "starter" },
        { label: "Generate an offer letter", skill: "Deals & Acquisition", actionId: "generate_offer", category: "action", requiredTier: "starter" },
        { label: "Draft a follow-up email", skill: "Communications", actionId: "compose_email", category: "action", requiredTier: "starter" },
        { label: "Check overdue payments", skill: "Operations", actionId: "delinquency_check", category: "insight" },
      ];
      
      const availableIds = new Set([...insights, ...actions].map(a => a.id));
      const enrichedSuggestions = suggestions.map(s => ({
        ...s,
        available: availableIds.has(s.actionId),
        currentTier: tier,
        canUseTrialToken: !availableIds.has(s.actionId) && s.category === "action" && trialTokens > 0,
      }));
      
      res.json({ 
        suggestions: enrichedSuggestions,
        trialTokens,
        tier,
      });
    } catch (err) {
      Errors.internal(res, err);
    }
  });

  // Get trial token info
  api.get("/api/assistant/trial-tokens", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const trialTokens = await storage.getTrialTokens(org.id);
      const tier: SubscriptionTier = effectiveTierFor(org);
      
      res.json({
        trialTokens,
        tier,
        maxTokens: 5, // Initial tokens granted to new users
      });
    } catch (err) {
      Errors.internal(res, err);
    }
  });

  // ============================================
  // VA (VIRTUAL ASSISTANTS) SYSTEM
  // ============================================
  
  // Get all VA agents for the organization.
  // FOUNDER-ONLY (customer autonomy clarity program, 2026-09-02, founder
  // decision 7): initializeVaAgents CREATES the per-org VA rows on first read,
  // and those rows carry an `autonomyLevel` the customer surface no longer
  // offers. The customer's one control is Settings → Pax; this lane is a
  // founder instrument until it has a real rail.
  api.get("/api/va/agents", isAuthenticated, getOrCreateOrg, requireFounder, async (req, res) => {
    try {
      const org = req.organization;
      const agents = await storage.initializeVaAgents(org.id);
      res.json(agents);
    } catch (error) {
      logger.error("Error fetching VA agents", error instanceof Error ? error : undefined);
      Errors.internal(res, error);
    }
  });

  // Get a specific VA agent
  api.get("/api/va/agents/:id", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const agentId = parseInt(routeParam(req.params.id));
      const agent = await storage.getVaAgent(org.id, agentId);
      
      if (!agent) {
        return Errors.notFound(res, "Agent");
      }
      
      res.json(agent);
    } catch (error) {
      Errors.internal(res, error);
    }
  });
  
  // Update a VA agent settings
  const updateVaAgentSchema = z.object({
    isActive: z.boolean().optional(),
    autonomyLevel: z.enum(["suggest", "auto_execute", "manual"]).optional(),
    settings: z.record(z.string(), z.unknown()).optional(),
  }).passthrough();

  // FOUNDER-ONLY — see GET /api/va/agents above: this is the undocumented
  // place a customer could set a VA "autonomyLevel"; the customer's stance
  // lives in organizations.pax_controls (PATCH /api/pax/controls).
  api.patch("/api/va/agents/:id", isAuthenticated, getOrCreateOrg, requireFounder, async (req, res) => {
    try {
      const org = req.organization;
      const agentId = parseInt(routeParam(req.params.id));
      const agent = await storage.getVaAgent(org.id, agentId);

      if (!agent) {
        return Errors.notFound(res, "Agent");
      }

      const parsed = updateVaAgentSchema.safeParse(req.body);
      if (!parsed.success) {
        return Errors.validationFailed(res, parsed.error.issues);
      }
      const updated = await storage.updateVaAgent(agentId, parsed.data, org.id);
      res.json(updated);
    } catch (error) {
      Errors.internal(res, error);
    }
  });
  
  // Get VA actions (activity feed)
  api.get("/api/va/actions", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const options: { agentId?: number; status?: string; limit?: number } = {};
      
      if (req.query.agentId) options.agentId = parseInt(req.query.agentId as string);
      if (req.query.status) options.status = req.query.status as string;
      if (req.query.limit) options.limit = Math.min(100, parseInt(req.query.limit as string));
      
      const { vaAgentService } = await import("./ai/vaService");
      const actions = await storage.getVaActions(org.id, options);
      res.json(await vaAgentService.actionsInLeadScope(org, getUserId(req), actions));
    } catch (error) {
      Errors.internal(res, error);
    }
  });
  
  // Get pending actions count
  api.get("/api/va/actions/pending/count", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const count = await storage.getPendingActionsCount(org.id);
      res.json({ count });
    } catch (error) {
      Errors.internal(res, error);
    }
  });
  
  // Approve an action
  api.post("/api/va/actions/:id/approve", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const { vaAgentService } = await import("./ai/vaService");
      const org = req.organization;
      const user = req.user;
      const userId = user?.id || user.id;
      const actionId = parseInt(routeParam(req.params.id));

      const action = await storage.getVaAction(org.id, actionId);
      // F-D31 IDOR fix: refuse to approve another org's action. 404 (not 403)
      // hides existence so an attacker can't enumerate action ids.
      if (!action || action.organizationId !== org.id) {
        return Errors.notFound(res, "Action");
      }
      // An action about a lead outside this person's assigned leads does not
      // exist for them, here and on reject and execute.
      if ((await vaAgentService.actionsInLeadScope(org, userId, [action])).length === 0) {
        return Errors.notFound(res, "Action");
      }

      const updated = await storage.approveVaAction(actionId, userId, org.id);
      
      // Execute the action after approval
      const executionResult = await vaAgentService.executeAgentAction(updated);
      
      // Get the final updated action with execution result
      const finalAction = await storage.getVaAction(org.id, actionId);
      res.json({ action: finalAction, executionResult });
    } catch (error) {
      Errors.internal(res, error);
    }
  });
  
  // Reject an action
  const rejectActionSchema = z.object({
    reason: z.string().optional(),
  });

  api.post("/api/va/actions/:id/reject", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const actionId = parseInt(routeParam(req.params.id));
      const parsed = rejectActionSchema.safeParse(req.body);
      if (!parsed.success) {
        return Errors.validationFailed(res, parsed.error.issues);
      }
      const { reason } = parsed.data;

      const action = await storage.getVaAction(org.id, actionId);
      // F-D31 IDOR fix.
      if (!action || action.organizationId !== org.id) {
        return Errors.notFound(res, "Action");
      }

      const { vaAgentService } = await import("./ai/vaService");
      if ((await vaAgentService.actionsInLeadScope(org, getUserId(req), [action])).length === 0) {
        return Errors.notFound(res, "Action");
      }

      const updated = await storage.rejectVaAction(actionId, reason || "Rejected by user", org.id);
      res.json(updated);
    } catch (error) {
      Errors.internal(res, error);
    }
  });
  
  // Process a task with an agent
  const vaTaskSchema = z.object({
    task: z.string().min(1, "Task description is required"),
  });

  api.post("/api/va/agents/:type/task", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const { vaAgentService } = await import("./ai/vaService");
      const org = req.organization;
      const agentType = routeParam(req.params.type) as any;
      const parsed = vaTaskSchema.safeParse(req.body);
      if (!parsed.success) {
        return Errors.validationFailed(res, parsed.error.issues);
      }
      const { task } = parsed.data;

      const usageCheck = await checkUsageLimit(org.id, "ai_requests");
      if (!usageCheck.allowed) {
        return refusePlanLimit(res, usageCheck);
      }

      const result = await vaAgentService.processAgentTask(org.id, agentType, task, getUserId(req));
      res.json(result);
    } catch (error) {
      logger.error("VA Task error", error instanceof Error ? error : undefined);
      Errors.internal(res, error);
    }
  });
  
  // Get VA agent status
  api.get("/api/va/agents/:type/status", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const { vaAgentService } = await import("./ai/vaService");
      const org = req.organization;
      const agentType = routeParam(req.params.type) as any;
      
      const status = await vaAgentService.getAgentStatus(org.id, agentType);
      const seen = (actions: typeof status.pendingActions) => vaAgentService.actionsInLeadScope(org, getUserId(req), actions);
      res.json({ ...status, pendingActions: await seen(status.pendingActions), recentActions: await seen(status.recentActions) });
    } catch (error) {
      Errors.internal(res, error);
    }
  });
  
  // Execute action manually
  api.post("/api/va/actions/:id/execute", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const { vaAgentService } = await import("./ai/vaService");
      const org = req.organization;
      const actionId = parseInt(routeParam(req.params.id));

      const action = await storage.getVaAction(org.id, actionId);
      // F-D31 IDOR fix: explicit org gate so a customer can't execute another
      // org's approved action.
      if (!action || action.organizationId !== org.id) {
        return Errors.notFound(res, "Action");
      }

      if ((await vaAgentService.actionsInLeadScope(org, getUserId(req), [action])).length === 0) {
        return Errors.notFound(res, "Action");
      }

      if (action.status !== "approved") {
        return Errors.badRequest(res, "Action must be approved before execution");
      }
      
      const result = await vaAgentService.executeAgentAction(action);
      const finalAction = await storage.getVaAction(org.id, actionId);
      res.json({ action: finalAction, executionResult: result });
    } catch (error) {
      Errors.internal(res, error);
    }
  });
  
  // POST /api/va/actions/process-autonomous is GONE (customer autonomy
  // clarity program, 2026-09-02, founder decision 7): it let any signed-in
  // customer run vaService.processAutonomousActions — the one path that
  // executed VA actions with no tap and no client caller.

  // A briefing's figures count every lead in the account and it is stored once
  // for the whole team, so it cannot be narrowed to one person's leads. Someone
  // limited to their assigned leads is told that, rather than shown the totals.
  const refuseWholeBookBriefing = async (req: AuthenticatedRequest, res: Response): Promise<boolean> => {
    if (!(await assignedLeadScopeForRequest(req))) return false;
    Errors.forbidden(res, "This briefing covers the whole account, and your access covers the leads assigned to you.");
    return true;
  };

  // Get briefings
  api.get("/api/va/briefings", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      if (await refuseWholeBookBriefing(req, res)) return;
      const limit = Math.min(100, parseInt(req.query.limit as string) || 10);
      const briefings = await storage.getVaBriefings(org.id, limit);
      res.json(briefings);
    } catch (error) {
      Errors.internal(res, error);
    }
  });
  
  // Generate a new briefing
  api.post("/api/va/briefings/generate", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      if (await refuseWholeBookBriefing(req, res)) return;
      const { vaAgentService } = await import("./ai/vaService");
      const org = req.organization;
      const usageCheck = await checkUsageLimit(org.id, "ai_requests");
      if (!usageCheck.allowed) {
        return refusePlanLimit(res, usageCheck);
      }
      const briefing = await vaAgentService.generateBriefing(org.id);
      res.json(briefing);
    } catch (error) {
      logger.error("Briefing generation error", error instanceof Error ? error : undefined);
      Errors.internal(res, error);
    }
  });
  
  // Mark briefing as read
  api.post("/api/va/briefings/:id/read", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      if (await refuseWholeBookBriefing(req, res)) return;
      const briefingId = parseInt(routeParam(req.params.id));
      // Tenant-scoped: without the org key this returned (and flipped) another
      // organization's briefing by guessed id (2026-09-04).
      const updated = await storage.markBriefingRead(briefingId, getOrganizationId(req as AuthenticatedRequest));
      res.json(updated);
    } catch (error) {
      Errors.internal(res, error);
    }
  });
  
  // Get calendar events
  api.get("/api/va/calendar", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const startDate = req.query.start ? new Date(req.query.start as string) : undefined;
      const endDate = req.query.end ? new Date(req.query.end as string) : undefined;
      const events = await storage.getVaCalendarEvents(org.id, startDate, endDate);
      res.json(events);
    } catch (error) {
      Errors.internal(res, error);
    }
  });
  
  // Create calendar event
  const createCalendarEventSchema = z.object({
    title: z.string().min(1, "Title is required"),
    description: z.string().optional(),
    startDate: z.string(),
    endDate: z.string().optional(),
    allDay: z.boolean().optional(),
    eventType: z.string().optional(),
    relatedEntityType: z.string().optional(),
    relatedEntityId: z.number().int().optional(),
  });

  api.post("/api/va/calendar", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const parsed = createCalendarEventSchema.safeParse(req.body);
      if (!parsed.success) {
        return Errors.validationFailed(res, parsed.error.issues);
      }
      // Map the request shape onto the va_calendar_events insert type:
      // startTime/endTime are timestamps (Date), eventType is required.
      // TODO(tsc): va_calendar_events uses relatedLeadId/relatedPropertyId/
      // relatedActionId, not generic relatedEntityType/relatedEntityId, so those
      // request fields are not persisted here.
      const { title, description, startDate, endDate, eventType, allDay } = parsed.data;
      const event = await storage.createVaCalendarEvent({
        organizationId: org.id,
        title,
        description,
        eventType: eventType ?? "task",
        startTime: new Date(startDate),
        endTime: endDate ? new Date(endDate) : null,
        allDay: allDay ?? false,
      });
      res.json(event);
    } catch (error) {
      Errors.internal(res, error);
    }
  });

  // ============================================
  // VOICE TRANSCRIPTION (Whisper mic input)
  // ============================================

  const audioUpload = createUploadMiddleware({ maxSizeMB: 25 });

  // Whether to offer the microphone at all.
  api.get("/api/ai/voice-input", isAuthenticated, getOrCreateOrg, async (_req, res) => {
    res.json({ available: isTranscriptionConfigured() });
  });

  api.post("/api/ai/voice/transcribe", isAuthenticated, getOrCreateOrg, audioUpload.single("audio"), async (req, res) => {
    const file = req.file;
    if (!file) return Errors.badRequest(res, "No audio file provided");
    if (!isTranscriptionConfigured()) {
      return Errors.serviceUnavailable(res, "Voice input isn't available on this workspace right now. Please type your message instead.");
    }
    try {
      const { text } = await transcribeAudio({
        data: file.buffer,
        filename: file.originalname || "audio.webm",
        mimeType: file.mimetype || "audio/webm",
      });
      res.json({ transcript: text });
    } catch (err) {
      logger.error("[pax] voice input could not be transcribed", err);
      Errors.serviceUnavailable(res, "That recording couldn't be turned into text. Try again, or type your message.");
    }
  });

  // ============================================
  // AI MEMORY VIEWER — MOVED, not deleted (2026-08-27)
  // ============================================
  //
  // GET/DELETE /api/ai/memory lived here reading the `ai_memory` table, and
  // SHADOWED the pair in routes-admin.ts that reads `pax_memory` — the table
  // the memory panel's data actually lives in and the one Pax writes. Both
  // pairs were org-scoped (no tenancy difference); the difference was WHICH
  // TABLE, and this one was the wrong one: the panel listed ai_memory rows
  // while delete claimed success against a list nobody was writing to.
  // routes-admin.ts:4334/4351 is now the single live pair. Do not re-add an
  // /api/ai/memory route here.

  // ============================================
  // SCHEDULED TASK RUN HISTORY
  // ============================================

  api.get("/api/ai/scheduled-tasks/:id/runs", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const taskId = parseInt(routeParam(req.params.id));
      // Canonical run history (FQ-3 PR 2): only the org's pax_prompt tasks
      // have history on this Pax-shaped route; anything else reads empty.
      const task = await storage.getScheduledTaskByOrg(org.id, taskId);
      if (!task || task.type !== "pax_prompt") return res.json([]);
      const runs = await storage.getScheduledTaskRuns(taskId, org.id, 20);
      res.json(taskRunsAsSeenBy(task, runs, getUserId(req)));
    } catch (err) {
      Errors.internal(res, err);
    }
  });

  // (2026-06-10, Tier 1A approval kernel) The old in-memory
  // __paxPendingApprovals map + POST /api/ai/conversations/:id/approve-tool
  // endpoint were dead bypass machinery: nothing ever populated the map, so
  // the endpoint 404'd and the client fell back to a natural-language
  // "Confirmed, please proceed" message — approval theater. Approvals now
  // flow through the structural kernel: executeTool freezes
  // approval-required calls as pending_actions rows and
  // POST /api/pax/pending-actions/:id/approve (routes-pax-insights.ts)
  // executes exactly the frozen, hash-verified row.

  // ============================================
  // SSE: REAL-TIME OBSERVATIONS STREAM
  // ============================================

  // Map of orgId → Set of SSE response objects
  // Each open stream, and who is reading it.
  const obsClients: ObservationStreams = new Map();
  (global as any).__paxObsClients = obsClients;

  api.get("/api/pax/observations/stream", isAuthenticated, getOrCreateOrg, (req, res) => {
    const org = req.organization;
    res.setHeader("Content-Type", "text/event-stream");
    res.setHeader("Cache-Control", "no-cache");
    res.setHeader("Connection", "keep-alive");
    res.setHeader("X-Accel-Buffering", "no");
    res.flushHeaders();

    const MAX_CLIENTS_PER_ORG = 10;
    if (!obsClients.has(org.id)) obsClients.set(org.id, new Map());
    const orgSet = obsClients.get(org.id)!;

    // Evict oldest client if at cap (oldest = first inserted, but Set doesn't track order;
    // if at cap, reject this new connection gracefully instead of evicting silently)
    if (orgSet.size >= MAX_CLIENTS_PER_ORG) {
      // Remove the first (oldest) client to make room
      const oldest = orgSet.keys().next().value;
      try { oldest?.end(); } catch {}
      if (oldest) orgSet.delete(oldest);
    }
    orgSet.set(res, getUserId(req as AuthenticatedRequest));

    // Heartbeat every 25s
    const heartbeat = setInterval(() => {
      try { res.write(": heartbeat\n\n"); } catch { clearInterval(heartbeat); }
    }, 25_000);

    req.on("close", () => {
      clearInterval(heartbeat);
      obsClients.get(org.id)?.delete(res);
    });
  });

}

type ObservationStreams = Map<number, Map<Response, string>>;

/**
 * Push something Pax noticed to the org's open streams. A member limited to
 * their assigned leads is skipped when `about` is someone else's lead. Throws
 * when nobody can say who is limited; both callers treat a push as best-effort.
 */
export async function pushObservationSSE(orgId: number, observation: Record<string, unknown>, about: NoticeSubject): Promise<void> {
  const streams = (global as { __paxObsClients?: ObservationStreams }).__paxObsClients?.get(orgId);
  if (!streams || streams.size === 0) return;
  const skip = await usersToSkip(orgId, about);
  const payload = `data: ${JSON.stringify(observation)}\n\n`;
  for (const [res, userId] of streams) {
    if (skip.has(userId)) continue;
    try { res.write(payload); } catch {}
  }
}
