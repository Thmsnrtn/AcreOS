import OpenAI from "openai";
import { storage } from "../storage";
import { creditService } from "./credits";
import {
  SupportCase,
  SupportMessage,
  SupportPlaybook,
  SUPPORT_CATEGORIES,
  InsertSupportCase,
  InsertSupportMessage,
  InsertSupportAction,
} from "@shared/schema";
import { logActivity } from "./systemActivityLogger";
import { logger } from "../utils/logger";
import { tracedLlmCall } from "./tracedLlmCall";
import { sanitizePrompt, USER_DATA_SYSTEM_CLAUSE } from "../utils/sanitizePrompt";
import { validatePaxResponse } from "../utils/validatePaxResponse";
import { OPENAI_DIRECT_MODELS, openAiModelIdFor } from "./models";
import { clock } from "../utils/clock";

// Lazy client: constructing OpenAI at module scope threw at import time when
// the key was unset, so the first hit on any support-brain route surfaced as
// a generic 500. Resolving at call time lets a missing key throw the typed
// NO_AI_PROVIDER shape instead, which Errors.internal maps to a clean 503.
let openaiSingleton: OpenAI | null = null;
function getOpenAI(): OpenAI {
  if (!process.env.AI_INTEGRATIONS_OPENAI_API_KEY) {
    const err = new Error("AI provider not configured — set AI_INTEGRATIONS_OPENAI_API_KEY");
    err.name = "NoAIProviderError";
    (err as { code?: string }).code = "NO_AI_PROVIDER";
    throw err;
  }
  openaiSingleton ??= new OpenAI({
    apiKey: process.env.AI_INTEGRATIONS_OPENAI_API_KEY,
    baseURL: process.env.AI_INTEGRATIONS_OPENAI_BASE_URL,
    // P1-16 D1: 30s per request + 1 retry. The SDK default is 10 minutes /
    // 2 retries — under any provider stall that holds the Node socket for
    // up to 30 minutes per request, exhausting the connection pool.
    // Mirrors the aiRouter precedent; this bound is the per-call ceiling.
    timeout: 30_000,
    maxRetries: 1,
  });
  return openaiSingleton;
}

/**
 * `gpt-4o-mini` on OpenAI, `openai/gpt-4o-mini` on OpenRouter. Same reasoning
 * as `vaModel()` in ai/vaService.ts: this service builds its own client from
 * AI_INTEGRATIONS_OPENAI_BASE_URL, a secret with no default that the
 * quota-incident runbook tells the operator to repoint at OpenRouter — at which
 * point the bare id 404s. Resolved from the same env var the client is built
 * from so the two cannot disagree.
 */
function brainModel(): string {
  return openAiModelIdFor(
    process.env.AI_INTEGRATIONS_OPENAI_BASE_URL,
    OPENAI_DIRECT_MODELS.GPT4O_MINI,
  );
}

interface ClassificationResult {
  category: string;
  confidence: number;
  suggestedPlaybook?: string;
  sentiment: "positive" | "neutral" | "negative" | "frustrated";
  urgency: "low" | "medium" | "high" | "critical";
}

interface ActionResult {
  success: boolean;
  message: string;
  data?: any;
}

const ESCALATION_THRESHOLDS = {
  maxAiAttempts: 3,
  lowConfidenceThreshold: 0.4,
};

export class SupportBrainService {
  async classifyMessage(
    message: string,
    context: { organizationId: number; existingCase?: SupportCase }
  ): Promise<ClassificationResult> {
    const playbooks = await storage.getSupportPlaybooks();

    const systemPrompt = `You are a support case classifier for Eighty Chains, a land investment management platform.

Analyze the user's message and classify it:
1. Category: One of: billing, technical, account, feature, bug, data, integration, other
2. Confidence: 0-1 score of how confident you are in the classification
3. Suggested playbook: Match to one of these playbooks if applicable: ${playbooks.map((p) => p.slug).join(", ")}
4. Sentiment: positive, neutral, negative, or frustrated
5. Urgency: low, medium, high, or critical

Available playbooks and their triggers:
${playbooks.map((p) => `- ${p.slug}: ${p.triggerPatterns?.join(", ")}`).join("\n")}

Respond in JSON format only:
{
  "category": "string",
  "confidence": number,
  "suggestedPlaybook": "string or null",
  "sentiment": "string",
  "urgency": "string"
}

${USER_DATA_SYSTEM_CLAUSE}`;

    // P0-14: classifier input is raw customer text — wrap in delimiters.
    const safeMessage = sanitizePrompt(message, { maxLength: 4000, source: "supportBrain.classify" });

    try {
      const { content } = await tracedLlmCall({
        agentCodename: "pax",
        purpose: "support_classify",
        organizationId: context.organizationId,
        decisionId: context.existingCase?.id ?? null,
        model: brainModel(),
        systemPrompt,
        userPrompt: safeMessage,
        client: getOpenAI(),
        origin: "customer",
        request: {
            model: brainModel(),
            messages: [
              { role: "system", content: systemPrompt },
              { role: "user", content: safeMessage },
            ],
            temperature: 0.3,
            response_format: { type: "json_object" },
          },
      });

      const result = JSON.parse(content || "{}");
      return {
        category: result.category || "other",
        confidence: result.confidence || 0.5,
        suggestedPlaybook: result.suggestedPlaybook,
        sentiment: result.sentiment || "neutral",
        urgency: result.urgency || "medium",
      };
    } catch (error) {
      logger.error("Classification error", error);
      return {
        category: "other",
        confidence: 0.3,
        sentiment: "neutral",
        urgency: "medium",
      };
    }
  }

  async createCase(
    organizationId: number,
    userId: string,
    subject: string,
    initialMessage: string
  ): Promise<{ case: SupportCase; classification: ClassificationResult }> {
    const classification = await this.classifyMessage(initialMessage, {
      organizationId,
    });

    const priority =
      classification.urgency === "critical"
        ? 5
        : classification.urgency === "high"
          ? 4
          : classification.urgency === "medium"
            ? 2
            : 1;

    const supportCase = await storage.createSupportCase({
      organizationId,
      userId,
      subject,
      category: classification.category,
      status: "ai_handling",
      priority,
      aiClassification: classification,
    });

    await storage.createSupportMessage({
      caseId: supportCase.id,
      role: "user",
      content: initialMessage,
    });

    // Legal / compliance intake → one urgent founder ask. Never throws.
    const { escalateLegalIntake } = await import("./supportLegalIntake");
    await escalateLegalIntake({
      table: "support_cases",
      recordId: supportCase.id,
      organizationId,
      subject,
      description: initialMessage,
    });

    return { case: supportCase, classification };
  }

  async handleMessage(
    caseId: number,
    message: string,
    organizationId: number
  ): Promise<{ response: string; actionsTaken: string[]; escalated: boolean }> {
    // Tier 1F: org-pinned — a caseId from another tenant resolves to not-found.
    const supportCase = await storage.getSupportCase(organizationId, caseId);
    if (!supportCase) {
      throw new Error("Support case not found");
    }

    await storage.createSupportMessage({
      caseId,
      role: "user",
      content: message,
    });

    const classification = await this.classifyMessage(message, {
      organizationId,
      existingCase: supportCase,
    });

    if (classification.confidence < ESCALATION_THRESHOLDS.lowConfidenceThreshold) {
      return this.escalateCase(supportCase, "Low confidence in classification");
    }

    const currentAttempts = (supportCase.aiAttempts || 0) + 1;
    if (currentAttempts >= ESCALATION_THRESHOLDS.maxAiAttempts) {
      return this.escalateCase(supportCase, "Maximum AI attempts reached");
    }

    await storage.updateSupportCase(organizationId, caseId, {
      aiAttempts: currentAttempts,
    });

    const playbook = classification.suggestedPlaybook
      ? await storage.getSupportPlaybook(classification.suggestedPlaybook)
      : null;

    if (playbook) {
      return this.executePlaybook(supportCase, playbook, message, organizationId);
    }

    return this.generateContextualResponse(supportCase, message, organizationId);
  }

  private async executePlaybook(
    supportCase: SupportCase,
    playbook: SupportPlaybook,
    userMessage: string,
    organizationId: number
  ): Promise<{ response: string; actionsTaken: string[]; escalated: boolean }> {
    const actionsTaken: string[] = [];
    const actionsAttempted: Array<{
      action: string;
      success: boolean;
      details?: string;
    }> = [];
    let allSucceeded = true;

    for (const step of playbook.steps || []) {
      const result = await this.executeAction(
        step.actionType,
        step.actionParams,
        organizationId,
        supportCase.id
      );

      actionsAttempted.push({
        action: step.actionType,
        success: result.success,
        details: result.message,
      });

      if (result.success) {
        actionsTaken.push(step.successMessage);
      } else {
        allSucceeded = false;
        if (!step.continueOnFailure) {
          break;
        }
      }
    }

    await storage.incrementPlaybookUsage(playbook.slug, allSucceeded);

    // The default no longer promises a person (2026-12-19): when the playbook
    // cannot escalate, nothing below hands the case to anyone, and the
    // not-implemented steps above now land here honestly instead of passing.
    const response = allSucceeded
      ? await this.generatePlaybookResponse(playbook, actionsTaken, organizationId)
      : playbook.failureResponse ||
        "I couldn't complete every step of that, so I haven't marked it as fixed.";

    await storage.createSupportMessage({
      caseId: supportCase.id,
      role: "ai_support",
      content: response,
      aiModel: brainModel(),
      aiConfidence: allSucceeded ? "0.9" : "0.5",
      playbookUsed: playbook.slug,
      actionsAttempted,
    });

    if (!allSucceeded && playbook.canEscalate) {
      return this.escalateCase(supportCase, "Playbook execution failed");
    }

    if (allSucceeded) {
      await storage.updateSupportCase(supportCase.organizationId, supportCase.id, {
        status: "awaiting_user",
      });
    }

    return { response, actionsTaken, escalated: false };
  }

  private async executeAction(
    actionType: string,
    params: Record<string, any>,
    organizationId: number,
    caseId: number
  ): Promise<ActionResult> {
    try {
      switch (actionType) {
        case "get_credit_balance": {
          const balance = await creditService.getBalance(organizationId);
          return {
            success: true,
            message: `Current balance: $${(balance / 100).toFixed(2)}`,
            data: { balance },
          };
        }

        case "get_recent_usage": {
          const usage = await storage.getUsageRecords(organizationId, params.days || 30);
          const totalSpent = usage.reduce(
            (sum, u) => sum + Number(u.totalCostCents || 0),
            0
          );
          return {
            success: true,
            message: `Recent usage: ${usage.length} actions, $${(totalSpent / 100).toFixed(2)} total`,
            data: { usage, totalSpent },
          };
        }

        // NOT IMPLEMENTED, and now says so (2026-12-19, support remedy
        // honesty). This returned success with the constant
        // `hasRecentIssues: true` and "Checked for recent issues" — it checked
        // nothing, and a playbook step reported a finding it never made. A
        // step that did not happen fails, so the playbook's failure path
        // (a person) takes over instead of a fabricated success.
        case "check_recent_issues": {
          return {
            success: false,
            message: "Not checked: there is no recent-issue check behind this step, so nothing was looked at.",
            data: { implemented: false },
          };
        }

        // NO GOODWILL CREDITS (founder decision 2026-12-20: a support credit
        // returns only what a failed platform action cost, never a flat
        // gesture the model chooses). This step used to add up to $2 of
        // credits on the support pass's own judgment, tied to no charge — a
        // price decision made by a model, and farmable one case at a time
        // (fraud lens FRAUD-010). The charges a failed action costs are
        // already returned where the platform detects the failure: an
        // undelivered Pax turn (paxTurnFunding), a failed send
        // (routes-campaigns), a credit-pool refund (creditPool). The ledger
        // records no "failed but not refunded" charge for this step to point
        // at, so it cannot verify a claim; it changes nothing, says so, and
        // the playbook's failure path hands the case to a person.
        case "issue_courtesy_credit": {
          await storage.createSupportAction({
            caseId,
            actionType: "credit_adjustment",
            actionDetails: { amount: 0, refused: "no_failed_charge_to_refund" },
            success: false,
            performedBy: "ai_support",
          });
          return {
            success: false,
            message:
              "No credit added. Support credits only return what a failed action cost, and charges for failures the platform detects are refunded automatically. This case is passed to the Eighty Chains team; if you think a charge was missed, say which one here.",
            data: { amount: 0, refused: "no_failed_charge_to_refund" },
          };
        }

        case "run_diagnostics": {
          const org = await storage.getOrganization(organizationId);
          return {
            success: true,
            message: "System diagnostics completed",
            data: {
              subscriptionTier: org?.subscriptionTier,
              subscriptionStatus: org?.subscriptionStatus,
              creditBalance: org?.creditBalance,
            },
          };
        }

        // NOT IMPLEMENTED (2026-12-19): both returned success with "Feature
        // identified" and did nothing, so the playbook recorded the step's
        // success message as an action taken. Same rule as above.
        case "identify_feature":
        case "generate_explanation": {
          return {
            success: false,
            message: `Not done: there is nothing behind the "${actionType}" step, so no feature was identified and no explanation was written.`,
            data: { implemented: false },
          };
        }

        default:
          return {
            success: false,
            message: `Unknown action type: ${actionType}`,
          };
      }
    } catch (error: any) {
      logger.error(`Action ${actionType} failed`, error);
      return { success: false, message: error.message };
    }
  }

  private async generatePlaybookResponse(
    playbook: SupportPlaybook,
    actionsTaken: string[],
    organizationId: number
  ): Promise<string> {
    const org = await storage.getOrganization(organizationId);
    const balance = await creditService.getBalance(organizationId);

    const contextInfo = `
Account Info:
- Subscription: ${org?.subscriptionTier || "free"}
- Credit Balance: $${(balance / 100).toFixed(2)}
- Actions Completed: ${actionsTaken.join(", ")}
`;

    const systemPrompt = `You are a helpful support agent for Eighty Chains, a land investment management platform.
Generate a friendly, professional response based on the actions taken and account context.
Keep the response concise but helpful. Do not use emojis.

${contextInfo}

The playbook's success response template: "${playbook.successResponse}"

Adapt this template with the specific details from the context. Be conversational and helpful.`;

    try {
      const { content } = await tracedLlmCall({
        agentCodename: "pax",
        purpose: "support_playbook_response",
        organizationId,
        model: brainModel(),
        systemPrompt,
        userPrompt: "Generate the response message.",
        metadata: { playbookSlug: playbook.slug, actionsTaken },
        client: getOpenAI(),
        origin: "customer",
        request: {
            model: brainModel(),
            messages: [
              { role: "system", content: systemPrompt },
              { role: "user", content: "Generate the response message." },
            ],
            temperature: 0.7,
            max_tokens: 300,
          },
      });

      return (
        content ||
        playbook.successResponse ||
        "Your request has been processed successfully."
      );
    } catch (error) {
      return (
        playbook.successResponse ||
        "Your request has been processed. Is there anything else I can help with?"
      );
    }
  }

  private async generateContextualResponse(
    supportCase: SupportCase,
    userMessage: string,
    organizationId: number
  ): Promise<{ response: string; actionsTaken: string[]; escalated: boolean }> {
    const messages = await storage.getSupportMessages(organizationId, supportCase.id);
    const org = await storage.getOrganization(organizationId);
    const balance = await creditService.getBalance(organizationId);

    const systemPrompt = `You are a helpful support agent for Eighty Chains, a land investment management platform.
Help the user with their question based on the conversation history and account context.

Account Context:
- Subscription Tier: ${org?.subscriptionTier || "free"}
- Credit Balance: $${(balance / 100).toFixed(2)}
- Case Category: ${supportCase.category}

Eighty Chains Features:
- CRM for managing land leads (buyers and sellers)
- Property inventory tracking
- Note/loan management for seller financing
- Direct mail, email, and SMS campaigns
- AI-powered due diligence and market analysis
- Deal pipeline tracking

Keep responses concise, professional, and helpful. Do not use emojis.
If you cannot resolve the issue, say so plainly and tell the user the case stays open here. Never say that a person, a specialist or a support agent is reviewing it or will reply by a certain time.

${USER_DATA_SYSTEM_CLAUSE}`;

    // P0-14: chat history contains customer-typed content; sanitize each turn.
    const chatHistory = messages.map((m) => ({
      role: m.role === "user" ? ("user" as const) : ("assistant" as const),
      content: m.role === "user"
        ? sanitizePrompt(m.content ?? "", { maxLength: 4000, source: "supportBrain.history" })
        : (m.content ?? ""),
    }));

    try {
      const { content } = await tracedLlmCall({
        agentCodename: "pax",
        purpose: "support_contextual_response",
        organizationId,
        decisionId: supportCase.id,
        model: brainModel(),
        systemPrompt,
        userPrompt: userMessage,
        client: getOpenAI(),
        origin: "customer",
        request: {
            model: brainModel(),
            messages: [{ role: "system", content: systemPrompt }, ...chatHistory],
            temperature: 0.7,
            max_tokens: 400,
          },
      });

      const validated = validatePaxResponse(
        content ||
          "I couldn't work out an answer to that. Your case stays open. Tell me what you were trying to do and what happened instead, and I will try again.",
        { source: "supportBrain.contextualResponse", organizationId },
      );
      const aiResponse = validated.response;

      await storage.createSupportMessage({
        caseId: supportCase.id,
        role: "ai_support",
        content: aiResponse,
        aiModel: brainModel(),
        aiConfidence: "0.7",
      });

      await storage.updateSupportCase(supportCase.organizationId, supportCase.id, {
        status: "awaiting_user",
      });

      return { response: aiResponse, actionsTaken: [], escalated: false };
    } catch (error) {
      logger.error("AI response generation failed", error);
      return this.escalateCase(supportCase, "AI response generation failed");
    }
  }

  private async escalateCase(
    supportCase: SupportCase,
    reason: string
  ): Promise<{ response: string; actionsTaken: string[]; escalated: boolean }> {
    await storage.updateSupportCase(supportCase.organizationId, supportCase.id, {
      status: "escalated",
      escalatedAt: clock.now(),
      escalationReason: reason,
    });

    // True of the system as it is: the case is flagged to the Eighty Chains team
    // (notifyFounderOfTicket below) and stays open. No support staff sit on a
    // queue, so no response time is stated.
    const response = `I couldn't settle this one myself, so I've passed your case to the Eighty Chains team. I can't tell you when they will answer. Your case stays open, and a reply will appear here in this conversation.

If there is anything else that would help them, add it here.`;

    await storage.createSupportMessage({
      caseId: supportCase.id,
      role: "system",
      content: `Case escalated: ${reason}`,
    });

    await storage.createSupportMessage({
      caseId: supportCase.id,
      role: "ai_support",
      content: response,
      aiModel: brainModel(),
    });

    logActivity({
      orgId: supportCase.organizationId,
      job: "support_brain",
      action: "ticket_escalated",
      summary: `Support ticket #${supportCase.id} escalated to human agent: ${reason}`,
      entityType: "support_case",
      entityId: String(supportCase.id),
    }).catch(() => {});

    // RAFE (Tahoe Wave-2): an escalation that only flips status="escalated" +
    // logs activity is NOT human-visible — the founder would never know Pax
    // handed off. Drop a founder-visible system_alerts row (the surface
    // /founder/escalations + the founder pulse read) so the handoff produces a
    // real queue entry and first-response SLA stays possible. Best-effort.
    try {
      const { notifyFounderOfTicket } = await import("./supportNotifications");
      const casePriority = typeof supportCase.priority === "number" ? supportCase.priority : 1;
      await notifyFounderOfTicket({
        orgId: supportCase.organizationId,
        ticketId: supportCase.id,
        subject: supportCase.subject,
        priority: casePriority >= 4 ? "high" : "normal",
        reason: "escalated",
        escalationReason: reason,
      });
    } catch (notifyErr) {
      logger.warn("[support-brain] escalation founder notification failed", {
        caseId: supportCase.id,
        err: String(notifyErr),
      });
    }

    return { response, actionsTaken: [], escalated: true };
  }

  async resolveCase(
    organizationId: number,
    caseId: number,
    resolutionSummary: string,
    resolvedBy: string = "ai_support"
  ): Promise<SupportCase | undefined> {
    const updated = await storage.updateSupportCase(organizationId, caseId, {
      status: "resolved",
      resolvedAt: clock.now(),
      resolutionSummary,
      resolutionType: resolvedBy === "ai_support" ? "auto_resolved" : "escalated_resolved",
    });
    if (resolvedBy === "ai_support" && updated) {
      logActivity({
        orgId: updated.organizationId,
        job: "support_brain",
        action: "ticket_auto_resolved",
        summary: `Support ticket #${caseId} auto-resolved by AI: ${resolutionSummary.slice(0, 100)}`,
        entityType: "support_case",
        entityId: String(caseId),
      }).catch(() => {});

      // Pillar R — the Support Agent earns trust on every successful
      // auto-resolution. After 10 consecutive resolutions Sophie graduates
      // to notify_only; after 50 more, to silent. Customer dissatisfaction
      // ratings (≤2) call recordRetract() in rateSatisfaction below, so
      // graduation is gated on customer-side outcome quality, not just
      // "did the playbook run without crashing."
      try {
        const { recordAcceptance } = await import("./trustGraduation");
        await recordAcceptance("sophie", "support_auto_resolve");
      } catch (err) {
        logger.warn("[support-brain] trustGraduation.recordAcceptance failed", { caseId, err: String(err) });
      }
    }
    return updated;
  }

  async rateSatisfaction(organizationId: number, caseId: number, rating: number): Promise<void> {
    await storage.updateSupportCase(organizationId, caseId, {
      userSatisfaction: rating,
      status: "closed",
    });

    // Pillar R — customer ratings ≤2 (out of 5) are a retract signal.
    // Demotes Sophie's tier and resets the consecutive-acceptance streak.
    if (rating <= 2) {
      try {
        const { recordRetract } = await import("./trustGraduation");
        await recordRetract("sophie", "support_auto_resolve");
      } catch (err) {
        logger.warn("[support-brain] trustGraduation.recordRetract failed", { caseId, rating, err: String(err) });
      }
    }
  }

  async getEscalatedCases(): Promise<SupportCase[]> {
    return storage.getEscalatedCases();
  }
}

export const supportBrainService = new SupportBrainService();
