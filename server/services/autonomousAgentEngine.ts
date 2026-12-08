/**
 * Autonomous Agent Engine
 *
 * Decides whether an agent action should:
 *   - AUTO_EXECUTE  — run immediately without human review
 *   - ESCALATE      — queue for human approval before executing
 *   - DENY          — block entirely (safety guardrail)
 *
 * Autonomy is configured per-agent via the `vaAgents` table.
 * Each action carries a RiskProfile that the engine scores against
 * the org's configured autonomy level and thresholds.
 */

import { db } from "../db";
import { vaAgents, agentTasks } from "@shared/schema";
import { eq, and, desc } from "drizzle-orm";
import { routeAITask, TaskComplexity } from "./aiRouter";
import { clock } from "../utils/clock";

// ─── Types ────────────────────────────────────────────────────────────────────

export type AutonomyLevel = "full_auto" | "supervised" | "manual";

export type ActionCategory =
  | "research"        // data lookups, due diligence — always safe
  | "draft"           // generate content but don't send — safe
  | "communication"   // send email/SMS to external parties — medium risk
  | "scheduling"      // schedule calls, follow-ups — medium risk
  | "financial"       // make or commit to financial decisions — high risk
  | "offer"           // send purchase offers — high risk
  | "contract"        // generate/sign contracts — high risk
  | "data_write"      // update CRM records — low-medium risk
  | "external_api";   // call external services — medium risk

export interface ActionRiskProfile {
  category: ActionCategory;
  /** Dollar value at stake (0 if non-financial) */
  financialImpact: number;
  /** True if action contacts external parties (leads, buyers) */
  isExternal: boolean;
  /** True if action is irreversible once taken */
  isIrreversible: boolean;
  /** Human-readable description for the approval UI */
  description: string;
  /**
   * Did the classifier RECOGNISE this action, or is `category` a guess?
   *
   * Optional so existing callers keep compiling, but absent is read as
   * unclassified — see `evaluate()`. The polarity is deliberate: a caller that
   * forgets to set this gets the cautious answer, not the permissive one.
   */
  classified?: boolean;
  /** Entity IDs for context */
  relatedLeadId?: number;
  relatedPropertyId?: number;
  relatedDealId?: number;
}

export type AutonomyDecision = "auto_execute" | "escalate" | "deny";

export interface DecisionResult {
  decision: AutonomyDecision;
  reason: string;
  riskScore: number;        // 0–100
  autonomyLevel: AutonomyLevel;
  requiresApproval: boolean;
}

// ─── Risk Scoring ─────────────────────────────────────────────────────────────

const CATEGORY_BASE_RISK: Record<ActionCategory, number> = {
  research:    5,
  draft:       10,
  data_write:  20,
  scheduling:  25,
  external_api:30,
  communication:40,
  financial:   70,
  offer:       80,
  contract:    90,
};

/**
 * The categories that actually exist, derived from the risk table rather than
 * re-listed — a second hand-written list is a second thing to forget to update,
 * and a category absent from CATEGORY_BASE_RISK scores `undefined`.
 */
const KNOWN_CATEGORIES: ReadonlySet<string> = new Set(Object.keys(CATEGORY_BASE_RISK));

function scoreRisk(profile: ActionRiskProfile): number {
  let score = CATEGORY_BASE_RISK[profile.category];

  // Boost for financial impact
  if (profile.financialImpact > 0) {
    if (profile.financialImpact >= 100_000) score += 25;
    else if (profile.financialImpact >= 10_000) score += 15;
    else if (profile.financialImpact >= 1_000) score += 8;
    else score += 3;
  }

  // Boost for external communication
  if (profile.isExternal) score += 10;

  // Boost for irreversibility
  if (profile.isIrreversible) score += 15;

  return Math.min(score, 100);
}

// ─── Thresholds by autonomy level ────────────────────────────────────────────

/**
 * If riskScore ≤ autoThreshold  → auto_execute
 * If riskScore ≤ escalateThreshold → escalate (show in approval queue)
 * Else → deny (blocked, user must initiate manually)
 */
const THRESHOLDS: Record<AutonomyLevel, { auto: number; escalate: number }> = {
  full_auto:  { auto: 85, escalate: 95 }, // auto-executes almost everything
  supervised: { auto: 25, escalate: 75 }, // auto-executes only research/drafts
  manual:     { auto: 0,  escalate: 30 }, // never auto-executes; most still escalatable
};

// ─── Engine ───────────────────────────────────────────────────────────────────

export class AutonomousAgentEngine {

  /**
   * Evaluate whether an action should be auto-executed, escalated, or denied.
   */
  async evaluate(
    organizationId: number,
    agentType: string,
    profile: ActionRiskProfile
  ): Promise<DecisionResult> {
    const level = await this.getAutonomyLevel(organizationId, agentType);
    const autoApproveCategories = await this.getAutoApproveCategories(organizationId, agentType);
    const escalateCategories = await this.getEscalateCategories(organizationId, agentType);

    const riskScore = scoreRisk(profile);
    const thresholds = THRESHOLDS[level];

    // Hard-coded escalation categories take priority
    if (escalateCategories.includes(profile.category)) {
      return {
        decision: "escalate",
        reason: `Category "${profile.category}" is configured to always require approval`,
        riskScore,
        autonomyLevel: level,
        requiresApproval: true,
      };
    }

    // An action the classifier did not RECOGNISE is not a low-risk action.
    //
    // `inferRiskProfile` used to fall through to `data_write` (base risk 20) for
    // any action string it had no branch for, under a comment reading "Default:
    // conservative". It was the opposite. 20 is at or below the auto threshold
    // for `supervised` — which is the level `getAutonomyLevel` returns when an
    // org has no config row, and the column default besides — so every
    // unrecognised action auto-executed unattended at the DEFAULT autonomy
    // level. That included `execute_skill`, the most general action in the
    // engine, which dispatches an arbitrary skill id: sendEmail,
    // startCollectionSequence, processPayoff, prepareContract.
    //
    // This check sits ABOVE the auto-approve list on purpose. That list is keyed
    // on `category`, and an unclassified profile's category is a guess — an org
    // that auto-approves `data_write` must not thereby launder every action
    // nobody has classified.
    //
    // It escalates rather than denies: the human sees it in the approval queue
    // and the work still happens on a tap. Denying would cancel legitimate tasks
    // and remove a capability instead of governing it.
    if (profile.classified !== true) {
      return {
        decision: "escalate",
        reason:
          `Action was not recognised by the risk classifier, so its risk is unknown ` +
          `(scored ${riskScore} as "${profile.category}" only for display). ` +
          `Unknown risk requires approval regardless of autonomy level.`,
        riskScore,
        autonomyLevel: level,
        requiresApproval: true,
      };
    }

    // Explicitly auto-approved categories — CAPPED BY THE AUTONOMY LEVEL.
    //
    // This list used to sit above the score bands with no ceiling at all, so an
    // org config field defeated the entire risk model. `autoApproveCategories:
    // ["contract"]` made `prepareContract` — base risk 90, scoring 100 with its
    // boosts — auto-execute, and it did so even at autonomy level `manual`,
    // whose own comment reads "never auto-executes". CATEGORY_BASE_RISK and
    // THRESHOLDS were both dead for any org that set the field, and the field is
    // writable through PUT /agents/:type/config behind nothing but
    // `isAuthenticated + getOrCreateOrg`.
    //
    // The cap is the level's own auto threshold. That keeps what the list is
    // FOR — an org tired of approving routine work can have a category skip the
    // +external / +irreversible boosts that push it over the line — while making
    // it impossible for the list to grant a category the level would not grant
    // at base risk. `manual` has an auto threshold of 0, so nothing is
    // auto-approvable there, which is what "never auto-executes" has to mean if
    // it means anything.
    //
    // This is the ceiling rule already recorded for agent authority: a ceiling
    // is a property of the ACTION CLASS, not of whoever issues the grant
    // (`isNeverPromote` in agentAuthorityGate.ts). It was learned there and not
    // applied here.
    if (autoApproveCategories.includes(profile.category)) {
      const baseRisk = CATEGORY_BASE_RISK[profile.category];
      if (baseRisk !== undefined && baseRisk <= thresholds.auto) {
        return {
          decision: "auto_execute",
          reason: `Category "${profile.category}" is in the auto-approve list`,
          riskScore,
          autonomyLevel: level,
          requiresApproval: false,
        };
      }
      // Above the ceiling: fall through to the score bands, which is where this
      // action was always going to be decided. Deliberately NOT an early
      // escalate — the score may still permit it on its own merits.
    }

    // Score-based decision
    if (riskScore <= thresholds.auto) {
      return {
        decision: "auto_execute",
        reason: `Risk score ${riskScore} is within auto-execute threshold (${thresholds.auto}) for ${level} mode`,
        riskScore,
        autonomyLevel: level,
        requiresApproval: false,
      };
    }

    if (riskScore <= thresholds.escalate) {
      return {
        decision: "escalate",
        reason: `Risk score ${riskScore} requires human approval in ${level} mode`,
        riskScore,
        autonomyLevel: level,
        requiresApproval: true,
      };
    }

    return {
      decision: "deny",
      reason: `Risk score ${riskScore} exceeds maximum allowed threshold (${thresholds.escalate}) for ${level} mode`,
      riskScore,
      autonomyLevel: level,
      requiresApproval: false,
    };
  }

  /**
   * Use AI to intelligently classify an agent action into a risk profile.
   * Call this when the action type is ambiguous.
   */
  async classifyAction(
    actionDescription: string,
    agentType: string,
    parameters: Record<string, any>,
    organizationId: number
  ): Promise<ActionRiskProfile> {
    const prompt = `You are a risk assessment AI for a land investment platform.
Classify this agent action into a risk profile (respond with JSON only):

Agent: ${agentType}
Action: ${actionDescription}
Parameters: ${JSON.stringify(parameters, null, 2)}

Respond with exactly this JSON structure:
{
  "category": "<research|draft|data_write|scheduling|external_api|communication|financial|offer|contract>",
  "financialImpact": <number in USD, 0 if none>,
  "isExternal": <true|false>,
  "isIrreversible": <true|false>,
  "description": "<one sentence human-readable description for approval UI>"
}`;

    try {
      const response = await routeAITask({
        taskType: "categorize",
        complexity: TaskComplexity.SIMPLE,
        messages: [
          { role: "system", content: "You are a risk classification assistant. Respond only with valid JSON." },
          { role: "user", content: prompt },
        ],
        responseFormat: "json",
        temperature: 0.1,
      });

      const parsed = JSON.parse(response.content);
      // PARSE the model's answer, do not cast it. `parsed.category || "data_write"`
      // accepted anything the model emitted — including a category that is not in
      // the union at all, which indexes CATEGORY_BASE_RISK to `undefined` and
      // makes scoreRisk return NaN — and silently substituted the score-20 band
      // when the field was missing. A category nobody can check is not a
      // classification.
      const category = KNOWN_CATEGORIES.has(parsed?.category)
        ? (parsed.category as ActionCategory)
        : null;
      return {
        category: category ?? "data_write",
        financialImpact: typeof parsed?.financialImpact === "number" ? parsed.financialImpact : 0,
        isExternal: parsed?.isExternal === true,
        isIrreversible: parsed?.isIrreversible === true,
        // Only a category the model actually named, and that we recognise,
        // counts as a classification. Anything else escalates in `evaluate()`.
        classified: category !== null,
        description: typeof parsed?.description === "string" ? parsed.description : actionDescription,
      };
    } catch {
      // A classification that FAILED is not a classification of "low risk".
      //
      // This branch said "Fallback to conservative profile" and returned the
      // score-20 band, so an LLM outage — or one malformed response — silently
      // reclassified every action as safe enough to auto-execute. The profile
      // below is explicitly UNCLASSIFIED: `evaluate()` escalates it to a human
      // regardless of autonomy level, which is what "we could not tell" should
      // mean.
      return {
        category: "data_write",
        financialImpact: 0,
        isExternal: false,
        isIrreversible: false,
        classified: false,
        description: actionDescription,
      };
    }
  }

  /**
   * Generate an intelligent summary of what the agent decided to do and why.
   * Used in the approval queue and activity feed.
   */
  async generateDecisionSummary(
    agentType: string,
    action: string,
    profile: ActionRiskProfile,
    decision: DecisionResult,
    outcome?: { success: boolean; details?: string }
  ): Promise<string> {
    if (!outcome) {
      // Pre-execution summary for escalation queue
      const verb = decision.decision === "auto_execute" ? "will automatically" : "wants to";
      return `${agentType.charAt(0).toUpperCase() + agentType.slice(1)} agent ${verb} ${profile.description}. Risk level: ${decision.riskScore}/100.`;
    }

    // Post-execution summary
    const status = outcome.success ? "successfully completed" : "failed to complete";
    return `${agentType.charAt(0).toUpperCase() + agentType.slice(1)} agent ${status}: ${profile.description}${outcome.details ? `. ${outcome.details}` : ""}.`;
  }

  // ─── Config helpers ─────────────────────────────────────────────────────────

  private async getAgentConfig(organizationId: number, agentType: string) {
    const configs = await db
      .select()
      .from(vaAgents)
      .where(
        and(
          eq(vaAgents.organizationId, organizationId),
          eq(vaAgents.agentType, agentType),
          eq(vaAgents.isEnabled, true)
        )
      )
      .limit(1);
    return configs[0] || null;
  }

  async getAutonomyLevel(organizationId: number, agentType: string): Promise<AutonomyLevel> {
    const config = await this.getAgentConfig(organizationId, agentType);
    if (!config) return "supervised"; // safe default
    return (config.autonomyLevel as AutonomyLevel) || "supervised";
  }

  async setAutonomyLevel(
    organizationId: number,
    agentType: string,
    level: AutonomyLevel
  ): Promise<void> {
    const existing = await this.getAgentConfig(organizationId, agentType);
    if (existing) {
      await db
        .update(vaAgents)
        .set({ autonomyLevel: level, updatedAt: clock.now() })
        .where(and(eq(vaAgents.id, existing.id), eq(vaAgents.organizationId, organizationId)));
    } else {
      await db.insert(vaAgents).values({
        organizationId,
        agentType,
        name: `${agentType.charAt(0).toUpperCase() + agentType.slice(1)} Agent`,
        autonomyLevel: level,
        isEnabled: true,
        isActive: false,
      });
    }
  }

  private async getAutoApproveCategories(
    organizationId: number,
    agentType: string
  ): Promise<ActionCategory[]> {
    const config = await this.getAgentConfig(organizationId, agentType);
    const cfgData = config?.config as any;
    return (cfgData?.autoApproveCategories as ActionCategory[]) || [];
  }

  private async getEscalateCategories(
    organizationId: number,
    agentType: string
  ): Promise<ActionCategory[]> {
    const config = await this.getAgentConfig(organizationId, agentType);
    const cfgData = config?.config as any;
    return (cfgData?.escalateToHuman as ActionCategory[]) || [];
  }

  async updateAgentConfig(
    organizationId: number,
    agentType: string,
    updates: {
      autonomyLevel?: AutonomyLevel;
      autoApproveCategories?: ActionCategory[];
      escalateToHuman?: ActionCategory[];
      maxActionsPerDay?: number;
      notifyOnAction?: boolean;
      customInstructions?: string;
    }
  ): Promise<void> {
    const existing = await this.getAgentConfig(organizationId, agentType);
    const existingCfg = (existing?.config as any) || {};

    const newConfig = {
      ...existingCfg,
      ...(updates.autoApproveCategories !== undefined && { autoApproveCategories: updates.autoApproveCategories }),
      ...(updates.escalateToHuman !== undefined && { escalateToHuman: updates.escalateToHuman }),
      ...(updates.maxActionsPerDay !== undefined && { maxActionsPerDay: updates.maxActionsPerDay }),
      ...(updates.notifyOnAction !== undefined && { notifyOnAction: updates.notifyOnAction }),
      ...(updates.customInstructions !== undefined && { customInstructions: updates.customInstructions }),
    };

    if (existing) {
      await db
        .update(vaAgents)
        .set({
          ...(updates.autonomyLevel && { autonomyLevel: updates.autonomyLevel }),
          config: newConfig,
          updatedAt: clock.now(),
        })
        .where(and(eq(vaAgents.id, existing.id), eq(vaAgents.organizationId, organizationId)));
    } else {
      await db.insert(vaAgents).values({
        organizationId,
        agentType,
        name: `${agentType.charAt(0).toUpperCase() + agentType.slice(1)} Agent`,
        autonomyLevel: updates.autonomyLevel || "supervised",
        isEnabled: true,
        isActive: false,
        config: newConfig,
      });
    }
  }

  async getAgentStatus(organizationId: number, agentType: string) {
    const config = await this.getAgentConfig(organizationId, agentType);
    const cfgData = config?.config as any;

    // Count pending tasks
    const pendingTasks = await db
      .select()
      .from(agentTasks)
      .where(
        and(
          eq(agentTasks.organizationId, organizationId),
          eq(agentTasks.agentType, agentType),
          eq(agentTasks.status, "pending")
        )
      );

    const reviewTasks = pendingTasks.filter(t => t.requiresReview);

    return {
      agentType,
      name: config?.name || `${agentType.charAt(0).toUpperCase() + agentType.slice(1)} Agent`,
      isEnabled: config?.isEnabled ?? true,
      isActive: config?.isActive ?? false,
      autonomyLevel: (config?.autonomyLevel as AutonomyLevel) || "supervised",
      lastActiveAt: config?.lastActiveAt,
      pendingTaskCount: pendingTasks.length,
      pendingApprovalCount: reviewTasks.length,
      metrics: config?.metrics || { totalActions: 0, successfulActions: 0, pendingApproval: 0, lastDayActions: 0 },
      config: {
        autoApproveCategories: cfgData?.autoApproveCategories || [],
        escalateToHuman: cfgData?.escalateToHuman || [],
        maxActionsPerDay: cfgData?.maxActionsPerDay || 50,
        notifyOnAction: cfgData?.notifyOnAction ?? true,
        customInstructions: cfgData?.customInstructions || "",
      },
    };
  }

  /** Record that an action was executed and update agent metrics. */
  async recordAction(
    organizationId: number,
    agentType: string,
    success: boolean
  ): Promise<void> {
    const config = await this.getAgentConfig(organizationId, agentType);
    if (!config) return;

    const existingMetrics = (config.metrics as any) || { totalActions: 0, successfulActions: 0, pendingApproval: 0, lastDayActions: 0 };
    await db
      .update(vaAgents)
      .set({
        lastActiveAt: clock.now(),
        metrics: {
          totalActions: (existingMetrics.totalActions || 0) + 1,
          successfulActions: (existingMetrics.successfulActions || 0) + (success ? 1 : 0),
          pendingApproval: existingMetrics.pendingApproval || 0,
          lastDayActions: (existingMetrics.lastDayActions || 0) + 1,
        },
        updatedAt: clock.now(),
      })
      .where(and(eq(vaAgents.id, config.id), eq(vaAgents.organizationId, organizationId)));
  }
}

export const autonomousAgentEngine = new AutonomousAgentEngine();
