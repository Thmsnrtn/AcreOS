/**
 * T45 — Predictive Lead Scoring Decay
 *
 * Lead scores decay over time when not contacted, and recover when
 * interactions occur. Runs nightly via BullMQ cron job.
 *
 * Rules:
 *   - Score decays 5% per week of no contact (min score 0)
 *   - Score recovers +10 points on any logged interaction
 *   - "Going cold" alert fires via Sophie Observer when score drops 20+ pts
 *   - Leads with score >= 80 that haven't been contacted in 14 days are flagged
 *
 * Register job with: registerLeadScoreDecayJob()
 */

import { db } from "../db";
import {
  leads,
  leadScoreHistory,
  leadActivities,
  notifications,
  organizations,
} from "@shared/schema";
import { and, desc, eq, gte, isNotNull, lt, notInArray, sql, isNull } from 'drizzle-orm';
import { jobQueueService } from "./jobQueue";
import { logger } from "../utils/logger";

import { TERMINAL_LEAD_STATUSES } from "@shared/lifecycle/pipeline-status";
import { clock } from "../utils/clock";
const DECAY_PER_WEEK = 0.05; // 5% per week
const DAYS_BEFORE_COLD_ALERT = 14;
const COLD_SCORE_DROP_THRESHOLD = 20;

// ─── Decay logic ──────────────────────────────────────────────────────────────

export async function decayOrganizationLeads(orgId: number): Promise<{
  processed: number;
  decayed: number;
  coldAlerts: number;
}> {
  const now = clock.now();
  const weeksPerDay = 1 / 7;

  // Fetch all active leads with their current scores
  const activeLeads = await db
    .select({
      id: leads.id,
      score: leads.score,
      lastContactedAt: leads.lastContactedAt,
      status: leads.status,
      firstName: leads.firstName,
      lastName: leads.lastName,
      organizationId: leads.organizationId,
    })
    .from(leads)
    .where(
      and(
        eq(leads.organizationId, orgId),
        // WAS `not in ('closed','lost','do_not_contact')`. Neither `lost`
        // nor `do_not_contact` is a lead status — opting out is a COLUMN
        // (`leads.optedOut`), not a status — so both terms were inert while
        // reading as protection. `dead`, which IS terminal, was missing.
        notInArray(leads.status, [...TERMINAL_LEAD_STATUSES]),
        isNull(leads.deletedAt),
      )
    );

  let decayed = 0;
  let coldAlerts = 0;

  // Resolve the org owner once — notifications require a recipient userId.
  const [orgRow] = await db
    .select({ ownerId: organizations.ownerId })
    .from(organizations)
    .where(eq(organizations.id, orgId));
  const ownerUserId = orgRow?.ownerId;

  for (const lead of activeLeads) {
    if (!lead.score || lead.score <= 0) continue;

    const lastContact = lead.lastContactedAt ? new Date(lead.lastContactedAt) : null;
    const daysSinceContact = lastContact
      ? (now.getTime() - lastContact.getTime()) / 86400000
      : 999;

    const weeksSinceContact = daysSinceContact * weeksPerDay;
    const decayFactor = 1 - Math.min(DECAY_PER_WEEK * weeksSinceContact, 0.5);
    const newScore = Math.max(0, Math.round(lead.score * decayFactor));

    if (newScore === lead.score) continue; // no change
    const drop = lead.score - newScore;

    // Update score
    await db
      .update(leads)
      .set({ score: newScore, updatedAt: now })
      .where(and(eq(leads.id, lead.id), eq(leads.organizationId, orgId)));

    // Record in history
    // TODO(tsc): lead_score_history has no free-text `reason` column; record the
    // category in triggerSource ("scheduled" for automated decay).
    await db.insert(leadScoreHistory).values({
      leadId: lead.id,
      organizationId: orgId,
      score: newScore,
      previousScore: lead.score,
      triggerSource: "scheduled",
      scoredAt: now,
    });

    decayed++;

    // Check if "going cold" alert is warranted
    const wasHot = lead.score >= 80;
    const isNowCold = newScore < lead.score - COLD_SCORE_DROP_THRESHOLD;
    const isUncontactedTooLong = daysSinceContact >= DAYS_BEFORE_COLD_ALERT;

    if (wasHot && isNowCold && isUncontactedTooLong && ownerUserId) {
      // Fire Sophie Observer alert via notification
      // TODO(tsc): notifications has no `priority` column; severity is carried in metadata.
      await db.insert(notifications).values({
        organizationId: orgId,
        userId: ownerUserId,
        type: "lead_going_cold",
        title: "Lead Going Cold",
        message: `${lead.firstName || ""} ${lead.lastName || "Lead"} hasn't been contacted in ${Math.round(daysSinceContact)} days. Score dropped from ${lead.score} to ${newScore}.`,
        entityType: "lead",
        entityId: lead.id,
        metadata: { priority: "high" },
      });
      coldAlerts++;
    }
  }

  return { processed: activeLeads.length, decayed, coldAlerts };
}

// ─── Score recovery on interaction ───────────────────────────────────────────

export async function applyScoreRecovery(
  organizationId: number,
  leadId: number,
  interactionType: string,
): Promise<void> {
  const [lead] = await db.select({ score: leads.score })
    .from(leads)
    .where(and(eq(leads.id, leadId), eq(leads.organizationId, organizationId)));

  if (!lead) return;

  const recovery = interactionType === "call" ? 15 : interactionType === "email" ? 8 : 10;
  const newScore = Math.min(100, (lead.score ?? 0) + recovery);

  await db.update(leads).set({
    score: newScore,
    lastContactedAt: clock.now(),
    updatedAt: clock.now(),
  }).where(and(eq(leads.id, leadId), eq(leads.organizationId, organizationId)));

  // TODO(tsc): lead_score_history has no free-text `reason` column; record the
  // category in triggerSource ("manual" for interaction-driven recovery).
  await db.insert(leadScoreHistory).values({
    leadId,
    organizationId,
    score: newScore,
    previousScore: lead.score ?? 0,
    triggerSource: "manual",
    scoredAt: clock.now(),
  });
}

// ─── Register nightly BullMQ cron job ────────────────────────────────────────

export async function registerLeadScoreDecayJob(): Promise<void> {
  // TODO(tsc): JobQueueService exposes no cron API (addCron). Recurring scheduling is
  // handled by the worker's runScheduledJobs.ts; here we just enqueue an initial run.
  jobQueueService.addJob(
    "lead-score-decay",
    { name: "lead-score-decay", orgId: null }, // orgId null = run for all orgs
  );
  logger.info("[LeadScoreDecay] Nightly decay job enqueued");
}

// ─── Job processor (called by BullMQ worker) ─────────────────────────────────

export async function processLeadScoreDecay(): Promise<void> {
  // Get all distinct org IDs with active leads
  const orgRows = await db
    .selectDistinct({ organizationId: leads.organizationId })
    .from(leads)
    // Same correction as decayOrganizationLeads above: `lost` and
    // `do_not_contact` are not lead statuses, and `dead` was missing.
    .where(and(notInArray(leads.status, [...TERMINAL_LEAD_STATUSES]), isNull(leads.deletedAt)));

  for (const { organizationId } of orgRows) {
    if (!organizationId) continue;
    const result = await decayOrganizationLeads(organizationId);
    if (result.coldAlerts > 0) {
      logger.info(`[LeadScoreDecay] Org ${organizationId}: ${result.decayed} decayed, ${result.coldAlerts} cold alerts`);
    }
  }
}
