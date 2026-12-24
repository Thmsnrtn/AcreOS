import { db } from "../db";
import { eq } from "drizzle-orm";
import { campaigns, type Campaign, type InsertCampaignOptimization } from "@shared/schema";
import { storage } from "../storage";
import { paxTurnFunding, reservePaxTurn, settlePaxTurn } from "./paxTurnFunding";
import { voiceLearningService } from "./voiceLearning";
import { getOpenAIClient } from "../utils/openaiClient";
import { MODELS } from "./models";
import { logger } from "../utils/logger";

import { sanitizePromptInline } from "../utils/sanitizePrompt";
import { clock } from "../utils/clock";
import { meteredChatCompletion } from "./aiSpendGuard";
import { untrackedCampaignEngagementPhrase } from "@shared/outreach/campaignEngagement";
import { withLoggedReplies } from "../storage/campaignReplies";

/**
 * Only what is measured. Open, click and delivery rates are NOT here: nothing
 * writes `totalOpened`, `totalClicked` or `totalDelivered` (see
 * shared/outreach/campaignEngagement.ts), so a rate computed from them was a 0
 * nothing measured — and it drove a "low open rate" issue, a score penalty and
 * a subject-line suggestion on every campaign. The optimizer advises only on
 * what it can see.
 *
 * Both are null until a reply is logged. Replies are counted only when they
 * are logged (shared/outreach/campaignReplies.ts), so none on record is not a
 * 0% response rate: it scores nothing, raises no issue and asks the AI nothing.
 */
export interface CampaignMetrics {
  responseRate: number | null;
  costPerResponse: number | null;
}

export interface OptimizationSuggestion {
  type: "content" | "timing" | "audience" | "budget";
  suggestion: string;
  reasoning: string;
  priority: "high" | "medium" | "low";
}

export type OptimizationSource = "ai" | "rules" | "none" | "no_replies";

const PERFORMANCE_BENCHMARKS = {
  responseRate: { poor: 1, good: 3 },
  costPerResponse: { poor: 50, good: 20 },
};

export class CampaignOptimizerService {
  analyzeCampaignPerformance(campaign: Campaign): CampaignMetrics {
    const totalSent = campaign.totalSent || 0;
    const totalResponded = campaign.totalResponded || 0;
    const spent = Number(campaign.spent) || 0;

    if (totalSent <= 0 || totalResponded <= 0) return { responseRate: null, costPerResponse: null };

    return {
      responseRate: Number(((totalResponded / totalSent) * 100).toFixed(2)),
      costPerResponse: Number((spent / totalResponded).toFixed(2)),
    };
  }

  /** Null when no reply is logged: there is nothing to score. */
  calculateOptimizationScore(campaign: Campaign): number | null {
    const metrics = this.analyzeCampaignPerformance(campaign);
    if (metrics.responseRate === null || metrics.costPerResponse === null) return null;
    let score = 50;

    if (metrics.responseRate >= PERFORMANCE_BENCHMARKS.responseRate.good) {
      score += 20;
    } else if (metrics.responseRate >= PERFORMANCE_BENCHMARKS.responseRate.poor) {
      score += 5;
    } else {
      score -= 15;
    }

    if (metrics.costPerResponse <= PERFORMANCE_BENCHMARKS.costPerResponse.good) {
      score += 10;
    } else if (metrics.costPerResponse <= PERFORMANCE_BENCHMARKS.costPerResponse.poor) {
      score += 0;
    } else {
      score -= 10;
    }

    return Math.max(0, Math.min(100, score));
  }

  identifyIssues(metrics: CampaignMetrics): string[] {
    const issues: string[] = [];

    if (metrics.responseRate !== null && metrics.responseRate < PERFORMANCE_BENCHMARKS.responseRate.poor) {
      issues.push("low_response_rate");
    }
    if (metrics.costPerResponse !== null && metrics.costPerResponse > PERFORMANCE_BENCHMARKS.costPerResponse.poor) {
      issues.push("high_cost_per_response");
    }

    return issues;
  }

  /**
   * `source` says what produced the suggestions: the AI call ("ai"), the
   * built-in rules when no AI answer was available ("rules"), or nothing
   * because the campaign meets every benchmark ("none", no AI call), or
   * nothing because no reply is logged ("no_replies", no AI call) — callers
   * must not present a non-AI answer as AI. Past the allowance the wall's refusal propagates (it is the
   * answer, not a reason to fall back silently).
   */
  async generateOptimizations(
    campaign: Campaign,
    opts: { origin: "customer" | "background" } = { origin: "customer" },
  ): Promise<{ suggestions: OptimizationSuggestion[]; source: OptimizationSource }> {
    if (this.analyzeCampaignPerformance(campaign).responseRate === null) {
      return { suggestions: [], source: "no_replies" };
    }

    const openai = getOpenAIClient();
    if (!openai) {
      logger.info("OpenAI API key not configured, skipping AI optimization generation");
      return { suggestions: this.generateFallbackOptimizations(campaign), source: "rules" };
    }

    const metrics = this.analyzeCampaignPerformance(campaign);
    const issues = this.identifyIssues(metrics);

    if (issues.length === 0) {
      // Every benchmark is met: nothing to ask the AI, and no AI call made.
      return { suggestions: [], source: "none" };
    }

    // Voice learning: incorporate org's communication style in suggestions
    let voiceContext = "";
    try {
      const profile = await voiceLearningService.getProfile(campaign.organizationId);
      if (profile && profile.sampleCount >= 3) {
        voiceContext = `\n\nIMPORTANT: This organization's communication style is ${profile.formality} and ${profile.tone}. ${profile.usesContractions ? "They use contractions." : "They avoid contractions."} Common phrases: ${profile.commonPhrases.slice(0, 3).join(", ") || "none detected"}. Tailor all content suggestions to match this voice.`;
      }
    } catch (_) { /* continue without voice */ }

    const prompt = `You are a marketing optimization expert for land investment campaigns. Analyze this campaign and provide specific, actionable suggestions.${voiceContext}

Campaign Details:
- Name: ${campaign.name}
- Type: ${campaign.type}
- Subject: ${sanitizePromptInline(campaign.subject || "Not specified")}
- Content Preview: ${sanitizePromptInline(campaign.content?.substring(0, 200) || "Not available")}

Current Performance Metrics:
- Response Rate: ${metrics.responseRate}% (our rule of thumb: below ${PERFORMANCE_BENCHMARKS.responseRate.poor}% needs attention, ${PERFORMANCE_BENCHMARKS.responseRate.good}% or more is fine)
- Cost Per Response: $${metrics.costPerResponse} (our rule of thumb: above $${PERFORMANCE_BENCHMARKS.costPerResponse.poor} needs attention, $${PERFORMANCE_BENCHMARKS.costPerResponse.good} or less is fine)

Not measured: ${untrackedCampaignEngagementPhrase()} are not tracked for this campaign. Do not state, estimate or advise on them.
The rules of thumb above are not measured averages: never call them an industry benchmark, and never state or predict a response rate, a multiple or a percentage improvement.

Identified Issues: ${issues.join(", ")}

Target Criteria: ${JSON.stringify(campaign.targetCriteria || {})}

Provide 2-4 specific optimization suggestions. For each suggestion, specify:
1. Type: one of "content", "timing", "audience", or "budget"
2. A specific, actionable suggestion
3. Clear reasoning explaining why this may help
4. Priority: "high", "medium", or "low" based on potential impact

Respond in JSON format:
{
  "suggestions": [
    {
      "type": "content",
      "suggestion": "Specific actionable suggestion",
      "reasoning": "Why this will help",
      "priority": "high"
    }
  ]
}`;

    // Margin guard (S3 follow-up): the optimizer used to hardcode gpt-4o for
    // every org — the Scale/Pro tier-downgrade ladder covered ONLY Pax chat,
    // so heavy free/capped orgs billed premium-model COGS invisibly here.
    // Resolve the org's pax tier and mirror its ladder onto this client:
    // free tier / soft-cap-downgraded orgs get the mini model. Fail-open to
    // the default so a tier lookup hiccup never breaks optimization.
    let model: string = MODELS.VISION;
    try {
      const { pickPaxModelForOrg, PAX_MODEL_HAIKU } = await import("./paxModelTier");
      const choice = await pickPaxModelForOrg(campaign.organizationId);
      if (choice.tier === "free" || choice.isDowngraded || choice.model === PAX_MODEL_HAIKU) {
        model = "openai/gpt-4o-mini";
      }
    } catch { /* keep default */ }

    try {
      const response = await meteredChatCompletion(openai, {
        model,
        messages: [{ role: "user", content: prompt }],
        temperature: 0.7,
        max_tokens: 1000,
        response_format: { type: "json_object" },
      }, {
        taskType: "campaign_optimization",
        orgId: campaign.organizationId,
        origin: opts.origin,
        // The batch run is background work the org pays for past its
        // allowance, so it counts toward it (founder decision 2026-10-17).
        allowanceMetered: opts.origin === "background",
      });

      const content = response.choices[0]?.message?.content;
      if (content) {
        const parsed = JSON.parse(content);
        return { suggestions: parsed.suggestions || [], source: "ai" };
      }
    } catch (error) {
      if ((error as { code?: string })?.code === "AI_ALLOWANCE_BYOK_REQUIRED") throw error;
      logger.error("Error generating AI optimizations", error);
      return { suggestions: this.generateFallbackOptimizations(campaign), source: "rules" };
    }

    return { suggestions: [], source: "ai" };
  }

  generateFallbackOptimizations(campaign: Campaign): OptimizationSuggestion[] {
    const metrics = this.analyzeCampaignPerformance(campaign);
    const suggestions: OptimizationSuggestion[] = [];

    if (metrics.responseRate !== null && metrics.responseRate < PERFORMANCE_BENCHMARKS.responseRate.poor) {
      suggestions.push({
        type: "audience",
        suggestion: "Refine your target audience criteria. Focus on property owners with higher motivation indicators such as out-of-state owners, properties with back taxes, or inherited properties.",
        reasoning: `Your response rate of ${metrics.responseRate}% is below the ${PERFORMANCE_BENCHMARKS.responseRate.poor}% we use as a rule of thumb to flag a campaign. It is not a measured average. Check who is on the list before you change the message.`,
        priority: "high",
      });
    }

    if (metrics.costPerResponse !== null && metrics.costPerResponse > PERFORMANCE_BENCHMARKS.costPerResponse.poor) {
      suggestions.push({
        type: "budget",
        suggestion: "Consider reallocating budget to higher-performing segments. Pause spending on lists or demographics with zero responses, and increase investment in segments showing positive engagement.",
        reasoning: `Your cost per response of $${metrics.costPerResponse} is above the $${PERFORMANCE_BENCHMARKS.costPerResponse.poor} we use as a rule of thumb to flag a campaign. It is not a measured average. Moving money away from segments that never reply cuts waste.`,
        priority: "medium",
      });
    }

    return suggestions;
  }

  async optimizeCampaign(
    stored: Campaign,
    opts: { origin: "customer" | "background" } = { origin: "customer" },
  ): Promise<{
    metrics: CampaignMetrics;
    score: number | null;
    suggestions: OptimizationSuggestion[];
    savedOptimizations: number;
    source: OptimizationSource;
  }> {
    const [campaign] = await withLoggedReplies(stored.organizationId, [stored]);
    const metrics = this.analyzeCampaignPerformance(campaign);
    const score = this.calculateOptimizationScore(campaign);
    const { suggestions, source } = await this.generateOptimizations(campaign, opts);

    let savedOptimizations = 0;
    for (const suggestion of suggestions) {
      try {
        await storage.createCampaignOptimization({
          organizationId: campaign.organizationId,
          campaignId: campaign.id,
          type: suggestion.type,
          suggestion: suggestion.suggestion,
          reasoning: suggestion.reasoning,
          priority: suggestion.priority,
          implemented: false,
        });
        savedOptimizations++;
      } catch (err) {
        logger.error("Error saving optimization suggestion", err);
      }
    }

    await db.update(campaigns)
      .set({
        // Nothing was analyzed when no reply is logged.
        lastOptimizedAt: source === "no_replies" ? campaign.lastOptimizedAt : clock.now(),
        optimizationScore: score,
        updatedAt: clock.now(),
      })
      .where(eq(campaigns.id, campaign.id));

    return { metrics, score, suggestions, savedOptimizations, source };
  }

  async processOrganizationCampaigns(
    organizationId: number,
    options: { limit?: number } = {}
  ): Promise<{
    processed: number;
    totalSuggestions: number;
    creditsUsed: number;
    errors: string[];
  }> {
    const { limit = 5 } = options;
    const result = {
      processed: 0,
      totalSuggestions: 0,
      creditsUsed: 0,
      errors: [] as string[],
    };

    try {
      // A campaign with no logged reply has nothing to analyze, so it is left
      // out before anything is reserved: it used to be read as a 0% response
      // rate and spend an AI turn (and past the allowance, credits) on advice
      // about a number nobody measured.
      const due = await storage.getCampaignsNeedingOptimization(organizationId);
      const campaignsToProcess = (await withLoggedReplies(organizationId, due)).filter((c) => (c.totalResponded ?? 0) > 0);

      for (const campaign of campaignsToProcess.slice(0, limit)) {
        // Same rule as a Pax turn (founder decision 2026-10-17), decided per
        // unit because this run's own metered spend moves the allowance: no
        // charge inside the included allowance, credits after — taken before
        // the AI call and refunded when the AI did not answer (a rules
        // fallback is not what was paid for).
        const paxLane = await paxTurnFunding(organizationId);
        const reservation = await reservePaxTurn(organizationId, paxLane, { description: "Campaign optimization (AI)" });
        if (!reservation.ok) {
          result.errors.push(`Insufficient credits for campaign ${campaign.id} optimization`);
          break;
        }

        let settled = false;
        try {
          const optimizationResult = await this.optimizeCampaign(campaign, { origin: "background" });
          const delivered = optimizationResult.source === "ai";
          settled = true;
          await settlePaxTurn(reservation.charge, delivered
            ? { delivered: true, metadata: { feature: "campaign_optimization", campaignId: campaign.id } }
            : { delivered: false, reason: "AI unavailable; rules fallback" });
          if (delivered && reservation.charge.fundedBy === "balance") result.creditsUsed += 1;
          result.processed++;
          result.totalSuggestions += optimizationResult.savedOptimizations;
        } catch (err) {
          if (!settled) await settlePaxTurn(reservation.charge, { delivered: false, reason: "optimization failed" });
          result.errors.push(`Failed to optimize campaign ${campaign.id}: ${err}`);
        }
      }
    } catch (err) {
      result.errors.push(`Process error: ${err}`);
    }

    return result;
  }

  async getCampaignAnalytics(organizationId: number): Promise<{
    totalCampaigns: number;
    activeCampaigns: number;
    averageResponseRate: number | null;
    totalSpent: number;
    totalResponses: number;
    averageCostPerResponse: number | null;
    topPerformingCampaigns: Array<{
      id: number;
      name: string;
      responseRate: number;
      score: number | null;
    }>;
    campaignsNeedingAttention: number;
  }> {
    const allCampaigns = await withLoggedReplies(organizationId, await storage.getCampaigns(organizationId));
    
    let totalResponseRate = 0;
    let totalSpent = 0;
    let totalResponses = 0;
    let activeCampaigns = 0;
    let needingAttention = 0;
    const campaignsWithMetrics: Array<{
      id: number;
      name: string;
      responseRate: number;
      score: number | null;
    }> = [];

    for (const campaign of allCampaigns) {
      const metrics = this.analyzeCampaignPerformance(campaign);
      const score = this.calculateOptimizationScore(campaign);

      totalSpent += Number(campaign.spent) || 0;
      totalResponses += campaign.totalResponded || 0;

      if (campaign.status === "active") {
        activeCampaigns++;
      }

      if (score !== null && score < 50) {
        needingAttention++;
      }

      // No logged reply, no rate: left out of the average and the ranking.
      if (metrics.responseRate === null) continue;
      totalResponseRate += metrics.responseRate;
      campaignsWithMetrics.push({
        id: campaign.id,
        name: campaign.name,
        responseRate: metrics.responseRate,
        score,
      });
    }

    return {
      totalCampaigns: allCampaigns.length,
      activeCampaigns,
      averageResponseRate: campaignsWithMetrics.length > 0
        ? Number((totalResponseRate / campaignsWithMetrics.length).toFixed(2))
        : null,
      totalSpent,
      totalResponses,
      averageCostPerResponse: totalResponses > 0 
        ? Number((totalSpent / totalResponses).toFixed(2)) 
        : null,
      topPerformingCampaigns: campaignsWithMetrics
        .sort((a, b) => b.responseRate - a.responseRate)
        .slice(0, 5),
      campaignsNeedingAttention: needingAttention,
    };
  }
}

export const campaignOptimizerService = new CampaignOptimizerService();
