/**
 * churnEngine.ts
 *
 * Scores every paying organization on a 0–100 churn risk scale and
 * automatically triggers Pax re-engagement for high-risk orgs.
 *
 * Scoring signals (weighted):
 *   30pts — Days since last org activity (login / entity creation)
 *   25pts — Feature breadth: how many modules have data (leads/notes/props/campaigns)
 *   20pts — Data depth: total records (invested users don't churn)
 *   15pts — Payment health: dunning stage
 *   10pts — Open support load
 *
 * Run daily from server/index.ts at 6am.
 */

import { db } from "../db";
import { appOrigin } from "../utils/appOrigin";
import {
  organizations,
  leads,
  notes,
  properties,
  campaigns,
  deals,
  supportCases,
  teamMembers,
  activityLog,
  systemAlerts,
} from "@shared/schema";
import { eq, count, sql, and, isNull, gt, type SQL } from "drizzle-orm";
import { realDeal, realLead, realNote, realProperty } from "./onboarding/sampleFilters";
import { logActivity } from "./systemActivityLogger";
import { sendRegisteredEmail } from "./emailRegistry";
import { isFounderEmail } from "./founder";
import { logger } from "../utils/logger";
import { recordSense } from "./autopilot/perception";
import { clock } from "../utils/clock";

const RESCUE_RISK_THRESHOLD = 85;  // auto-send rescue email
const ALERT_RISK_THRESHOLD = 80;   // create systemAlert
// A paying customer with no activity for this many days is a churn signal on
// its own. The weighted score cannot get there: a customer who has used four
// modules with real data scores ~50 at 16 quiet days (inactivity is capped at
// 30 points and breadth/depth subtract for engaged users), far below 80/85.
// 14 days = two full weeks without a login or edit; shorter would flag normal
// travel/closing cycles for a land investor, longer would learn about it too late.
const QUIET_PAYER_DAYS = 14;

const RESCUE_RECOVERY_THRESHOLD = 40; // risk below this = recovered → clear rescue cooldown
const RESCUE_COOLDOWN_DAYS = 60;      // a rescue this old (while no longer high-risk) also clears the cooldown

// Milestone keys (stored as string[] in organizations.milestonesReached)
export const MILESTONES = {
  FIRST_LEAD: "first_lead",
  LEADS_50: "leads_50",
  FIRST_NOTE: "first_note",
  NOTES_10: "notes_10",
  FIRST_DEAL_CLOSED: "first_deal_closed",
  FIRST_CAMPAIGN_SENT: "first_campaign_sent",
} as const;

type MilestoneKey = (typeof MILESTONES)[keyof typeof MILESTONES];

async function countRecords(
  table: any,
  orgId: number,
  realOnly?: SQL,
): Promise<number> {
  try {
    const [row] = await db
      .select({ n: count() })
      .from(table)
      .where(realOnly ? and(eq(table.organizationId, orgId), realOnly) : eq(table.organizationId, orgId));
    return Number(row?.n ?? 0);
  } catch {
    return 0;
  }
}

/** Days since last org activity, or null when the lookup failed (callers that
 *  alert must not treat a failed lookup as "quiet"). */
async function getDaysQuiet(orgId: number): Promise<number | null> {
  try {
    // Check activityLog for most recent entry for this org
    const [row] = await db
      .select({ createdAt: activityLog.createdAt })
      .from(activityLog)
      .where(eq(activityLog.organizationId, orgId))
      .orderBy(sql`${activityLog.createdAt} DESC`)
      .limit(1);

    if (!row?.createdAt) return 60; // no activity — assume 60 days
    const ms = clock.nowMs() - new Date(row.createdAt).getTime();
    return Math.floor(ms / (1000 * 60 * 60 * 24));
  } catch {
    return null;
  }
}

async function getDaysSinceLastActivity(orgId: number): Promise<number> {
  return (await getDaysQuiet(orgId)) ?? 30;
}

async function getOpenSupportCount(orgId: number): Promise<number> {
  try {
    const [row] = await db
      .select({ n: count() })
      .from(supportCases)
      .where(
        and(
          eq(supportCases.organizationId, orgId),
          isNull(supportCases.resolvedAt)
        )
      );
    return Number(row?.n ?? 0);
  } catch {
    return 0;
  }
}

export async function scoreOrg(orgId: number, org: { dunningStage?: string | null }): Promise<number> {
  const [
    daysSince,
    leadCount,
    noteCount,
    propCount,
    campaignCount,
    openTickets,
  ] = await Promise.all([
    getDaysSinceLastActivity(orgId),
    countRecords(leads, orgId),
    countRecords(notes, orgId),
    countRecords(properties, orgId),
    countRecords(campaigns, orgId),
    getOpenSupportCount(orgId),
  ]);

  // 1. Inactivity score (0–30)
  const inactivityScore = Math.min(30, Math.round((daysSince / 30) * 30));

  // 2. Feature breadth score (0–25, inverted — more breadth = lower risk)
  const modulesUsed = [leadCount, noteCount, propCount, campaignCount].filter((n) => n > 0).length;
  const breadthScore = Math.round(((4 - modulesUsed) / 4) * 25);

  // 3. Data depth score (0–20, inverted — more records = lower risk)
  const totalRecords = leadCount + noteCount + propCount + campaignCount;
  const depthScore = totalRecords === 0 ? 20 : Math.max(0, Math.round(20 - Math.min(20, totalRecords / 5)));

  // 4. Payment health score (0–15)
  const dunningMap: Record<string, number> = {
    none: 0,
    grace_period: 4,
    warning: 8,
    restricted: 12,
    suspended: 15,
    cancelled: 15,
  };
  const paymentScore = dunningMap[org.dunningStage ?? "none"] ?? 0;

  // 5. Support load score (0–10, inverted)
  const supportScore = Math.min(10, openTickets * 3);

  const total = inactivityScore + breadthScore + depthScore + paymentScore + supportScore;
  return Math.min(100, Math.max(0, total));
}

export async function detectMilestones(
  orgId: number,
  currentMilestones: string[]
): Promise<MilestoneKey[]> {
  const newMilestones: MilestoneKey[] = [];
  const existing = new Set(currentMilestones);

  // W4.5: FIRST_DEAL_CLOSED was declared (with referral-nudge copy waiting
  // on it) but never in this detection list — the referral loop dead-ended
  // at the single most celebratory moment in the product. Counting closed
  // deals here covers every close path (route, autonomous machine, import).
  const closedDealCount = await (async () => {
    try {
      const [row] = await db
        .select({ n: count() })
        .from(deals)
        .where(and(eq(deals.organizationId, orgId), eq(deals.status, "closed"), realDeal()));
      return Number(row?.n ?? 0);
    } catch {
      return 0;
    }
  })();

  // The sample book is not a milestone: "Try with sample data" seeds leads,
  // notes and CLOSED deals, and this sends a congratulations email and stores
  // the milestone for good (DEFECT-0137).
  const [lc, nc, pc, campaignCount] = await Promise.all([
    countRecords(leads, orgId, realLead()),
    countRecords(notes, orgId, realNote()),
    countRecords(properties, orgId, realProperty()),
    countRecords(campaigns, orgId),
  ]);

  const checks: Array<[MilestoneKey, boolean]> = [
    [MILESTONES.FIRST_LEAD, lc >= 1],
    [MILESTONES.LEADS_50, lc >= 50],
    [MILESTONES.FIRST_NOTE, nc >= 1],
    [MILESTONES.NOTES_10, nc >= 10],
    [MILESTONES.FIRST_CAMPAIGN_SENT, campaignCount >= 1],
    [MILESTONES.FIRST_DEAL_CLOSED, closedDealCount >= 1],
  ];

  for (const [key, achieved] of checks) {
    if (achieved && !existing.has(key)) {
      newMilestones.push(key);
    }
  }

  return newMilestones;
}

const MILESTONE_LABELS: Record<MilestoneKey, string> = {
  first_lead: "your first lead",
  leads_50: "50 leads",
  first_note: "your first seller-financed note",
  notes_10: "10 active notes",
  first_deal_closed: "your first closed deal",
  first_campaign_sent: "your first campaign",
};

async function sendMilestoneReferralNudge(
  orgId: number,
  ownerId: string,
  orgName: string,
  milestone: MilestoneKey
): Promise<void> {
  // Get owner email via teamMembers
  const [member] = await db
    .select({ email: teamMembers.email })
    .from(teamMembers)
    .where(and(eq(teamMembers.organizationId, orgId), eq(teamMembers.userId, ownerId)))
    .limit(1);

  const email = member?.email;
  if (!email || isFounderEmail(email)) return;

  const label = MILESTONE_LABELS[milestone] ?? milestone;

  // Tahoe E10: routed through the typed lifecycle registry. The voice-correct
  // copy (Land Investors, not "real estate professional") lives in the
  // milestone_nudge template.
  await sendRegisteredEmail(
    "milestone_nudge",
    {
      milestoneLabel: label,
      subject: `🎉 Congrats on reaching ${label} with RangeMeridian!`,
    },
    { to: email, organizationId: orgId },
  );

  await logActivity({
    orgId,
    job: "churn_engine",
    action: "milestone_referral_nudge_sent",
    summary: `Sent milestone referral nudge to ${orgName} for reaching: ${label}`,
    metadata: { milestone },
  });
}

async function triggerRescue(
  orgId: number,
  ownerId: string,
  orgName: string,
  riskScore: number
): Promise<void> {
  const [member] = await db
    .select({ email: teamMembers.email })
    .from(teamMembers)
    .where(and(eq(teamMembers.organizationId, orgId), eq(teamMembers.userId, ownerId)))
    .limit(1);

  const email = member?.email;
  if (!email || isFounderEmail(email)) return;

  // Tahoe E10: routed through the typed lifecycle registry (churn_rescue kind).
  await sendRegisteredEmail(
    "churn_rescue",
    {
      subject: "We noticed you haven't been around lately",
      headline: "Haven't seen you in a while",
      body: `We noticed you haven't logged into RangeMeridian recently. We want to make sure you're getting value from the platform.\n\nIs there something you're struggling with? A feature you wish existed? We'd love to hear from you — just reply to this email.\n\nOr log in now to pick up where you left off.`,
      ctaText: "Log back in",
      ctaUrl: `${appOrigin()}/today`,
    },
    { to: email, organizationId: orgId },
  );

  await db
    .update(organizations)
    .set({ churnRescueSentAt: clock.now() })
    .where(eq(organizations.id, orgId));

  await logActivity({
    orgId,
    job: "churn_engine",
    action: "rescue_email_sent",
    summary: `Pax sent re-engagement email to ${orgName} (churn risk score: ${riskScore})`,
    metadata: { riskScore },
  });
}

export const churnEngine = {
  async runForAllOrgs(): Promise<void> {
    const payingOrgs = await db
      .select({
        id: organizations.id,
        name: organizations.name,
        ownerId: organizations.ownerId,
        dunningStage: organizations.dunningStage,
        churnRescueSentAt: organizations.churnRescueSentAt,
        milestonesReached: organizations.milestonesReached,
        referralNudgeSentAt: organizations.referralNudgeSentAt,
      })
      .from(organizations)
      .where(
        and(
          sql`${organizations.subscriptionStatus} = 'active'`,
          sql`${organizations.subscriptionTier} != 'free'`,
          // The founder's own org (enterprise, rarely "active" in the product)
          // is not a customer: scoring it raised a quiet-payer churn signal
          // that ranked retain_at_risk against RangeMeridian itself every tick.
          sql`coalesce(${organizations.isFounder}, false) = false`
        )
      )
      .limit(500);

    let scored = 0, rescued = 0, alerted = 0, cooldownsReset = 0;

    for (const org of payingOrgs) {
      try {
        const risk = await scoreOrg(org.id, { dunningStage: org.dunningStage });

        await db
          .update(organizations)
          .set({
            churnRiskScore: risk,
            churnRiskUpdatedAt: clock.now(),
          })
          .where(eq(organizations.id, org.id));

        scored++;

        // ─── Rescue cooldown reset ──────────────────────────────────────────
        // A one-shot rescue (churnRescueSentAt set, never cleared except by an
        // admin) makes a rescued→recovered→re-deteriorating org permanently
        // invisible to auto-rescue. Clear the cooldown once the org has
        // genuinely recovered so both auto- and manual-rescue can re-fire:
        //   • risk has dropped below the recovery threshold, OR
        //   • the prior rescue is older than the cooldown window AND the org is
        //     no longer high-risk (sustained-healthy fallback).
        if (org.churnRescueSentAt && risk < RESCUE_RISK_THRESHOLD) {
          const rescueAgeDays = Math.floor(
            (clock.nowMs() - new Date(org.churnRescueSentAt).getTime()) / (1000 * 60 * 60 * 24)
          );
          const recovered = risk < RESCUE_RECOVERY_THRESHOLD;
          const cooledDown = rescueAgeDays >= RESCUE_COOLDOWN_DAYS;
          if (recovered || cooledDown) {
            await db
              .update(organizations)
              .set({ churnRescueSentAt: null })
              .where(eq(organizations.id, org.id));
            // Reflect the reset locally so this run's rescue gate can re-fire.
            org.churnRescueSentAt = null;
            cooldownsReset++;
            logActivity({
              orgId: org.id,
              job: "churn_engine",
              action: "rescue_cooldown_reset",
              summary: `Rescue cooldown cleared for ${org.name} (risk ${risk}/100, ${recovered ? "recovered below " + RESCUE_RECOVERY_THRESHOLD : rescueAgeDays + "d since last rescue"})`,
              metadata: { riskScore: risk, rescueAgeDays, reason: recovered ? "recovered" : "cooldown_elapsed" },
            }).catch(() => {});
          }
        }

        // A quiet paying customer is a churn signal even when the weighted
        // score stays under the alert threshold.
        const daysQuiet = await getDaysQuiet(org.id);
        const quietPayer = daysQuiet !== null && daysQuiet >= QUIET_PAYER_DAYS;

        // Create systemAlert for high-risk orgs
        if (risk >= ALERT_RISK_THRESHOLD || quietPayer) {
          const [existing] = await db
            .select({ id: systemAlerts.id })
            .from(systemAlerts)
            .where(
              and(
                eq(systemAlerts.organizationId, org.id),
                eq(systemAlerts.type, "churn_risk" as any),
                isNull(systemAlerts.resolvedAt)
              )
            )
            .limit(1);

          if (!existing) {
            await db.insert(systemAlerts).values({
              organizationId: org.id,
              type: "churn_risk" as any,
              severity: risk >= 90 ? "critical" : "warning",
              title: `Churn risk: ${org.name}`,
              message: `Org "${org.name}" has a churn risk score of ${risk}/100${quietPayer ? ` and no activity for ${daysQuiet} days` : ""}. Automated re-engagement${risk >= RESCUE_RISK_THRESHOLD ? " has been sent" : " may be needed"}.`,
              metadata: { riskScore: risk, daysQuiet },
            });
            alerted++;
            if (quietPayer) {
              // One sense row per new alert, so a long-quiet customer is not
              // re-counted daily.
              void recordSense("churn_signal", 1, { org: org.id, reason: "quiet_payer", daysQuiet });
            }
          }
        }

        // Auto-rescue at threshold, but only if not already sent
        if (risk >= RESCUE_RISK_THRESHOLD && !org.churnRescueSentAt) {
          await triggerRescue(org.id, org.ownerId, org.name, risk).catch(() => {});
          rescued++;
        }

        // Milestone detection + referral nudge
        const currentMilestones: string[] = Array.isArray(org.milestonesReached)
          ? org.milestonesReached
          : [];
        const newMilestones = await detectMilestones(org.id, currentMilestones);

        if (newMilestones.length > 0) {
          await db
            .update(organizations)
            .set({ milestonesReached: [...currentMilestones, ...newMilestones] as any })
            .where(eq(organizations.id, org.id));

          // Nudge for first new milestone (if healthy/engaged user and no prior nudge)
          if (risk < 40 && !org.referralNudgeSentAt) {
            await sendMilestoneReferralNudge(
              org.id,
              org.ownerId,
              org.name,
              newMilestones[0]
            ).catch(() => {});
            await db
              .update(organizations)
              .set({ referralNudgeSentAt: clock.now() })
              .where(eq(organizations.id, org.id));
          }
        }
      } catch (err) {
        logger.error(`[ChurnEngine] Error scoring org ${org.id}`, err);
      }
    }

    logger.info(`[ChurnEngine] Scored ${scored} orgs. ${alerted} new risk alerts. ${rescued} rescue emails sent. ${cooldownsReset} rescue cooldown(s) reset.`);
    logActivity({
      job: "churn_engine",
      action: "scoring_complete",
      summary: `Churn engine scored ${scored} paying orgs — ${alerted} new risk alert(s), ${rescued} rescue email(s) sent, ${cooldownsReset} rescue cooldown(s) reset`,
      metadata: { scored, alerted, rescued, cooldownsReset },
    }).catch(() => {});

    // Sovereign Company Protocol — Forge broadcasts churn summary to customer_signals channel
    if (alerted > 0 || rescued > 0) {
      try {
        const { agentCommsService } = await import("./agentComms");
        await agentCommsService.broadcast({
          from: "forge_revenue",
          channel: "customer_signals",
          priority: alerted > 2 ? "high" : "medium",
          subject: `Churn scan: ${scored} orgs scored, ${alerted} new risk alerts, ${rescued} rescue emails`,
          body: `Churn engine completed. ${alerted} organizations flagged as high-risk. ${rescued} rescue emails sent automatically.`,
          data: { scored, alerted, rescued },
        });
      } catch {}
    }
  },

  scoreOrg,
};
