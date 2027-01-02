import { db } from "../db";
import { and, eq } from "drizzle-orm";
import { leads, type Lead, type NurturingStage, type InsertLeadActivity } from "@shared/schema";
import { storage } from "../storage";
import { leadInsightFigures } from "../storage/bookAggregates";
import type { AssignedLeadScope } from "../storage/leadScope";
import { paxTurnFunding, reservePaxTurn, settlePaxTurn } from "./paxTurnFunding";
import { alertingService } from "./alerting";
import { getOpenAIClient } from "../utils/openaiClient";
import { logger } from "../utils/logger";
import { tracedLlmCall } from "./tracedLlmCall";
import { sanitizePromptInline } from "../utils/sanitizePrompt";
import { getPaxControls, type PaxControlsState } from "./paxControls";
import { recordPaxEffect } from "./paxReceipts";
import type { PaxStance } from "@shared/pax-controls";
import { clock } from "../utils/clock";
import { tellTeamOfBigLeads, type ScoredLead } from "./leads/bigLeadAlert";

export type ScoreFactors = {
  responseRecency?: number;
  emailEngagement?: number;
  sourceBonus?: number;
  statusBonus?: number;
  recencyPenalty?: number;
  total?: number;
};

const SCORING_WEIGHTS = {
  responseWithin7Days: 40,
  emailOpenPoints: 10,
  maxEmailEngagement: 30,
  referralSourceBonus: 15,
  websiteSourceBonus: 10,
  negotiatingStatusBonus: 25,
  interestedStatusBonus: 15,
  respondedStatusBonus: 20,
  qualifiedStatusBonus: 20,
  acceptedStatusBonus: 35,
  underContractBonus: 35,
  deadStatusPenalty: -50,
  daysSinceContactPenalty: -2,
  maxRecencyPenalty: -20,
};

const STAGE_THRESHOLDS = {
  hot: 80,
  warm: 50,
  cold: 20,
};

export class LeadNurturerService {
  calculateLeadScore(lead: Lead): { score: number; factors: ScoreFactors } {
    const factors: ScoreFactors = {};
    let score = 50;

    const lastContact = lead.lastContactedAt || lead.createdAt;
    const daysSinceContact = lastContact 
      ? Math.floor((clock.nowMs() - new Date(lastContact).getTime()) / (1000 * 60 * 60 * 24))
      : 30;

    if (lead.responses && lead.responses > 0 && daysSinceContact <= 7) {
      factors.responseRecency = SCORING_WEIGHTS.responseWithin7Days;
      score += SCORING_WEIGHTS.responseWithin7Days;
    }

    const emailOpens = lead.emailOpens || 0;
    const emailClicks = lead.emailClicks || 0;
    const emailEngagement = Math.min(
      (emailOpens * SCORING_WEIGHTS.emailOpenPoints) + (emailClicks * 15),
      SCORING_WEIGHTS.maxEmailEngagement
    );
    if (emailEngagement > 0) {
      factors.emailEngagement = emailEngagement;
      score += emailEngagement;
    }

    let sourceBonus = 0;
    if (lead.source === "referral") {
      sourceBonus = SCORING_WEIGHTS.referralSourceBonus;
    } else if (lead.source === "website") {
      sourceBonus = SCORING_WEIGHTS.websiteSourceBonus;
    }
    if (sourceBonus > 0) {
      factors.sourceBonus = sourceBonus;
      score += sourceBonus;
    }

    let statusBonus = 0;
    switch (lead.status) {
      case "negotiating":
        statusBonus = SCORING_WEIGHTS.negotiatingStatusBonus;
        break;
      case "interested":
        statusBonus = SCORING_WEIGHTS.interestedStatusBonus;
        break;
      case "responded":
        statusBonus = SCORING_WEIGHTS.respondedStatusBonus;
        break;
      case "qualified":
        statusBonus = SCORING_WEIGHTS.qualifiedStatusBonus;
        break;
      case "accepted":
      case "under_contract":
        statusBonus = SCORING_WEIGHTS.acceptedStatusBonus;
        break;
      case "dead":
        statusBonus = SCORING_WEIGHTS.deadStatusPenalty;
        break;
    }
    if (statusBonus !== 0) {
      factors.statusBonus = statusBonus;
      score += statusBonus;
    }

    const recencyPenalty = Math.max(
      daysSinceContact * SCORING_WEIGHTS.daysSinceContactPenalty,
      SCORING_WEIGHTS.maxRecencyPenalty
    );
    if (recencyPenalty < 0) {
      factors.recencyPenalty = recencyPenalty;
      score += recencyPenalty;
    }

    score = Math.max(0, Math.min(100, score));
    factors.total = score;

    return { score, factors };
  }

  segmentLead(score: number): NurturingStage {
    if (score >= STAGE_THRESHOLDS.hot) return "hot";
    if (score >= STAGE_THRESHOLDS.warm) return "warm";
    if (score >= STAGE_THRESHOLDS.cold) return "cold";
    return "dead";
  }

  /**
   * `customer`: the owner asked for this follow-up (POST /api/leads/:id/nurture)
   * — a Pax turn, counted and walled like chat. `background`: the batch run,
   * recorded so it counts toward the org's allowance (decision 2026-10-17).
   */
  async generateFollowUp(
    lead: Lead,
    opts: { origin: "customer" | "background" } = { origin: "background" },
  ): Promise<{ message: string; subject?: string } | null> {
    const openai = getOpenAIClient();
    if (!openai) {
      logger.info("OpenAI API key not configured, skipping AI follow-up generation");
      return null;
    }

    const context = {
      firstName: lead.firstName,
      lastName: lead.lastName,
      type: lead.type,
      status: lead.status,
      source: lead.source,
      city: lead.city,
      state: lead.state,
      nurturingStage: lead.nurturingStage,
      daysSinceLastContact: lead.lastContactedAt
        ? Math.floor((clock.nowMs() - new Date(lead.lastContactedAt).getTime()) / (1000 * 60 * 60 * 24))
        : null,
    };

    // P0-14: lead.firstName / lastName / city / state / source are user-controlled
    // and have flowed straight from CRM imports — sanitize before interpolating.
    const _safeFirst = sanitizePromptInline(context.firstName ?? "", { maxLength: 80, source: "leadNurturer.firstName" });
    const _safeLast = sanitizePromptInline(context.lastName ?? "", { maxLength: 80, source: "leadNurturer.lastName" });
    const _safeSource = sanitizePromptInline(context.source ?? "Unknown", { maxLength: 120, source: "leadNurturer.source" });
    const _safeCity = sanitizePromptInline(context.city ?? "", { maxLength: 120, source: "leadNurturer.city" });
    const _safeState = sanitizePromptInline(context.state ?? "", { maxLength: 60, source: "leadNurturer.state" });

    const prompt = `You are a professional land investment company representative. Generate a personalized follow-up email for a lead.

Lead Context:
- Name: ${_safeFirst} ${_safeLast}
- Type: ${context.type === "seller" ? "Property seller" : "Property buyer"}
- Current Status: ${context.status}
- Lead Source: ${_safeSource}
- Location: ${_safeCity}, ${_safeState}
- Engagement Level: ${context.nurturingStage}
${context.daysSinceLastContact ? `- Days since last contact: ${context.daysSinceLastContact}` : ""}

Generate a brief, professional follow-up email that:
1. Is warm but professional
2. References their situation appropriately
3. Includes a clear call-to-action
4. Is no more than 150 words

Respond in JSON format:
{
  "subject": "Email subject line",
  "message": "Email body text"
}`;

    try {
      const { content } = await tracedLlmCall({
        agentCodename: "pax",
        purpose: "lead_nurture_followup",
        organizationId: lead.organizationId,
        decisionId: lead.id,
        model: "openai/gpt-4o",
        userPrompt: prompt,
        metadata: { leadStage: context.nurturingStage, leadType: context.type },
        client: openai,
        origin: opts.origin,
        allowanceMetered: opts.origin === "background",
        request: {
            model: "openai/gpt-4o",
            messages: [{ role: "user", content: prompt }],
            temperature: 0.7,
            max_tokens: 500,
            response_format: { type: "json_object" },
          },
      });

      if (content) {
        const parsed = JSON.parse(content);
        return {
          subject: parsed.subject,
          message: parsed.message,
        };
      }
    } catch (error) {
      // Past the allowance, the wall's refusal is the answer — not a null that
      // reads as "the AI failed".
      if ((error as { code?: string })?.code === "AI_ALLOWANCE_BYOK_REQUIRED") throw error;
      logger.error("Error generating follow-up message", error);
    }

    return null;
  }

  async scheduleFollowUp(organizationId: number, leadId: number, date: Date): Promise<Lead> {
    const [updated] = await db
      .update(leads)
      .set({
        nextFollowUpAt: date,
        updatedAt: clock.now(),
      })
      .where(and(eq(leads.id, leadId), eq(leads.organizationId, organizationId)))
      .returning();
    return updated;
  }

  getNextFollowUpDate(stage: NurturingStage): Date {
    const now = clock.now();
    switch (stage) {
      case "hot":
        return new Date(now.getTime() + 1 * 24 * 60 * 60 * 1000);
      case "warm":
        return new Date(now.getTime() + 3 * 24 * 60 * 60 * 1000);
      case "cold":
        return new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000);
      default:
        return new Date(now.getTime() + 14 * 24 * 60 * 60 * 1000);
    }
  }

  /**
   * Score one lead and move it to the stage its score implies.
   *
   * `attribution` is present only when the unattended nurturing pass is the
   * caller (AUTONOMY_SPEC.md §4.7): a stage transition then leaves a receipt
   * in "What Pax did" — actor "rule", the org's stance at the time, and the
   * before/after stage — stating on the row that a score is an internal
   * write, not a message to anyone. A human re-scoring a lead by hand is the
   * human acting and leaves no Pax receipt.
   */
  async scoreLead(
    lead: Lead,
    attribution?: { stance: PaxStance | null },
  ): Promise<Lead> {
    const { score, factors } = this.calculateLeadScore(lead);
    const stage = this.segmentLead(score);
    
    const updated = await storage.updateLeadScore(lead.id, score, factors);
    
    if (updated.nurturingStage !== stage) {
      await db
        .update(leads)
        .set({ nurturingStage: stage })
        .where(and(eq(leads.id, lead.id), eq(leads.organizationId, lead.organizationId)));

      if (attribution) {
        const from = updated.nurturingStage ?? lead.nurturingStage ?? "new";
        await recordPaxEffect({
          orgId: lead.organizationId,
          actor: "rule",
          origin: "engine",
          engine: "lead_scoring",
          stance: attribution.stance,
          action: "lead_stage_changed",
          entityType: "lead",
          entityId: lead.id,
          description: `Lead moved from ${from} to ${stage} (score ${score}) — a score is not a message`,
          before: { nurturingStage: from, score: lead.score ?? null },
          after: { nurturingStage: stage, score },
          witnessed: false,
        });
      }
    }

    return { ...updated, nurturingStage: stage };
  }

  async processLeadsForOrg(
    organizationId: number,
    options: {
      scoringLimit?: number;
      generateFollowUps?: boolean;
      checkAging?: boolean;
      /**
       * The org's controls when the caller already read them this tick
       * (leadCampaignJobs reads once per org and hands them down). Absent,
       * this pass reads them itself — the gate is here either way.
       */
      controls?: PaxControlsState;
    } = {}
  ): Promise<{
    scored: number;
    followUpsScheduled: number;
    followUpsGenerated: number;
    creditsUsed: number;
    agingAlertsCreated: number;
    errors: string[];
    /**
     * True when the whole pass was skipped because the org's Pax pause is
     * active (pause coverage, 2026-09-02). Nothing was scored, scheduled,
     * generated or alerted; the next tick re-checks.
     */
    skippedPaused: boolean;
    /**
     * True when the whole pass was skipped because the org switched lead
     * scoring OFF (`pax_controls.leadScoring`, spec §4.4). A real Off: no
     * score, stage, follow-up or alert is written while it is off.
     */
    skippedOff: boolean;
  }> {
    const JOB_TYPE = `lead_nurturing_${organizationId}`;
    const { scoringLimit = 50, generateFollowUps = true, checkAging = true } = options;
    const result = {
      scored: 0,
      followUpsScheduled: 0,
      followUpsGenerated: 0,
      creditsUsed: 0,
      agingAlertsCreated: 0,
      errors: [] as string[],
      skippedPaused: false,
      skippedOff: false,
    };

    // ── Pax controls: the one reader (AUTONOMY_SPEC.md §4.4) ─────────────
    // This pass writes scores and nurturing stages, schedules follow-ups,
    // creates aging alerts and (when enabled) spends credits on LLM drafts —
    // all unattended, every 15 minutes. While the org is paused, or while its
    // lead-scoring switch is off, the entire pass is skipped for this tick
    // and says which; nothing is marked failed and no job status is touched,
    // so it simply runs on the first tick after the pause lifts or the switch
    // comes back. Fails CLOSED on a failed read. The pass runs at EITHER
    // stance — a score is an internal write, not a message — and each stage
    // transition leaves a receipt saying so.
    const controls = options.controls ?? await getPaxControls(organizationId);
    if (controls.paused) {
      logger.info(
        `[leadNurturer] skipped_paused — Pax is paused for org ${organizationId}`,
        {
          metadata: {
            organizationId,
            pausedUntil: controls.pausedUntil?.toISOString() ?? null,
            checkFailed: controls.checkFailed,
          },
        },
      );
      result.skippedPaused = true;
      return result;
    }
    if (!controls.leadScoring) {
      logger.info(
        `[leadNurturer] skipped_off — lead scoring is switched off for org ${organizationId}`,
        { metadata: { organizationId } },
      );
      result.skippedOff = true;
      return result;
    }
    const attribution = { stance: controls.checkFailed ? null : controls.stance };

    try {
      await storage.setJobStatus(JOB_TYPE, 'running');
      
      // No id cursor. The query is the bound: at most `scoringLimit` leads, only
      // those never scored or last scored over a day ago, longest-waiting first,
      // and scoring stamps lastScoreAt so a lead leaves the set for a day. The
      // cursor this had only ever rose, so every lead was scored once for life.
      const leadsNeedingScoring = await storage.getLeadsNeedingScoring(organizationId, scoringLimit);

      const justScored: ScoredLead[] = [];
      for (const lead of leadsNeedingScoring) {
        try {
          const scoredLead = await this.scoreLead(lead, attribution);
          result.scored++;
          justScored.push({ lead, before: lead.score ?? null, after: scoredLead.score ?? 0 });

          // Only when none is set: leads are rescored daily, and pushing the
          // date each time would mean it never arrives.
          if (!lead.nextFollowUpAt) {
            const nextFollowUp = this.getNextFollowUpDate(scoredLead.nurturingStage as NurturingStage);
            await this.scheduleFollowUp(organizationId, lead.id, nextFollowUp);
            result.followUpsScheduled++;
          }

          // The timeline records a change, not a daily "40 to 40".
          if (lead.score === scoredLead.score && lead.nurturingStage === scoredLead.nurturingStage) continue;
          await storage.createLeadActivity({
            organizationId,
            leadId: lead.id,
            type: "score_updated",
            description: `Score updated from ${lead.score || 'none'} to ${scoredLead.score}`,
            metadata: {
              oldScore: lead.score,
              newScore: scoredLead.score,
              factors: scoredLead.scoreFactors,
              stage: scoredLead.nurturingStage,
            },
          });
        } catch (err) {
          result.errors.push(`Failed to score lead ${lead.id}: ${err}`);
        }
      }

      void tellTeamOfBigLeads(organizationId, justScored);

      if (generateFollowUps) {
        const leadsDueForFollowUp = await storage.getLeadsDueForFollowUp(organizationId);

        for (const lead of leadsDueForFollowUp.slice(0, 10)) {
          if (lead.nurturingStage === "dead") continue;

          // Same rule as a Pax turn (founder decision 2026-10-17), decided per
          // unit because this run's own metered spend moves the allowance:
          // no charge inside the included allowance, credits after — taken
          // before the AI call and refunded when no follow-up comes back.
          const paxLane = await paxTurnFunding(organizationId);
          const reservation = await reservePaxTurn(organizationId, paxLane, { description: "AI lead follow-up (batch)" });
          if (!reservation.ok) {
            result.errors.push(`Insufficient credits for AI follow-up on lead ${lead.id}`);
            break;
          }

          let settled = false;
          try {
            const followUp = await this.generateFollowUp(lead, { origin: "background" });
            settled = true;
            await settlePaxTurn(reservation.charge, followUp
              ? { delivered: true, metadata: { feature: "lead_nurturing", leadId: lead.id } }
              : { delivered: false, reason: "no follow-up generated" });
            if (followUp && reservation.charge.fundedBy === "balance") result.creditsUsed += 1;

            if (followUp) {
              result.followUpsGenerated++;

              await storage.createLeadActivity({
                organizationId,
                leadId: lead.id,
                type: "ai_followup_generated",
                description: `AI generated follow-up: ${followUp.subject}`,
                metadata: {
                  subject: followUp.subject,
                  messagePreview: followUp.message.substring(0, 100),
                },
              });

              await db
                .update(leads)
                .set({
                  lastAIMessageAt: clock.now(),
                  nextFollowUpAt: this.getNextFollowUpDate(lead.nurturingStage as NurturingStage),
                  updatedAt: clock.now(),
                })
                .where(and(eq(leads.id, lead.id), eq(leads.organizationId, organizationId)));
            }
          } catch (err) {
            if (!settled) await settlePaxTurn(reservation.charge, { delivered: false, reason: "follow-up failed" });
            result.errors.push(`Failed to generate follow-up for lead ${lead.id}: ${err}`);
          }
        }
      }
      
      await storage.setJobStatus(JOB_TYPE, 'idle');
    } catch (err) {
      result.errors.push(`Process error: ${err}`);
      await storage.setJobStatus(JOB_TYPE, 'failed');
    }

    if (checkAging) {
      try {
        const agingResult = await alertingService.checkLeadAging(organizationId);
        result.agingAlertsCreated = agingResult.alertsCreated;
      } catch (err) {
        result.errors.push(`Aging check error: ${err}`);
      }
    }

    return result;
  }

  async getLeadInsights(organizationId: number, scope?: AssignedLeadScope): Promise<{
    totalLeads: number;
    byStage: Record<NurturingStage, number>;
    averageScore: number;
    leadsNeedingAttention: number;
    recentActivity: { type: string; count: number }[];
  }> {
    // Every live lead (DEFECT-0171): this tallied the capped getLeads list,
    // so past 5000 leads `totalLeads` read 5000 and the rest described only
    // the newest leads.
    const f = await leadInsightFigures(organizationId, clock.now(), scope);

    const byStage: Record<NurturingStage, number> = {
      hot: 0,
      warm: 0,
      cold: 0,
      dead: 0,
      new: 0,
    };
    for (const { stage, n } of f.byStage) {
      byStage[stage as NurturingStage] = (byStage[stage as NurturingStage] || 0) + n;
    }

    return {
      totalLeads: f.total,
      byStage,
      averageScore: f.scoredCount > 0 ? Math.round(f.scoreSum / f.scoredCount) : 0,
      leadsNeedingAttention: f.needingAttention,
      recentActivity: [],
    };
  }
}

export const leadNurturerService = new LeadNurturerService();
