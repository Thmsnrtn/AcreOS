/**
 * Growth Automation Engine
 *
 * Passive revenue growth without founder involvement.
 * Runs every 6 hours and executes revenue-generating automations:
 *
 * 1. UPSELL ENGINE
 *    Identifies free/starter tier users approaching their plan limits
 *    → Sends personalized upgrade invitations timed to peak motivation
 *    (when they just hit a limit is the highest-intent moment)
 *
 * 2. WIN-BACK ENGINE
 *    Organizations that cancelled in the last 30-90 days
 *    → 3-touch reactivation sequence with personalized offers
 *    → Touch 1 (7d after cancel): "We miss you" + feature highlight
 *    → Touch 2 (30d after cancel): Product update email
 *    → Touch 3 (60d after cancel): Special offer (if configurable)
 *
 * 3. REFERRAL ACTIVATION — DISARMED by default (P1-2 / CR-047)
 *    Power users (high activity, good NPS signals) who haven't referred anyone
 *    → Invite to referral program with personalized note
 *    → Track and credit referral conversions automatically
 *    The invite promised terms the referral machine never implemented
 *    ("1 month free" per referral + "20% off their first 3 months"); the one
 *    real program is server/services/referralReward.ts ($49 a side — see
 *    runReferralActivation). The send stays disarmed until a founder re-arms
 *    it via GROWTH_REFERRAL_INVITES_ENABLED=true; the copy below is written
 *    from the machine's own constants so a re-arm sends only true terms.
 *
 * 4. ENGAGEMENT REACTIVATION
 *    Active paying orgs that haven't logged in for 14+ days
 *    → AI-crafted re-engagement email with specific feature recommendations
 *    → Based on their actual data (deals pending, leads going cold, etc.)
 *
 * 5. EXPANSION REVENUE
 *    Pro/Scale tier orgs using >80% of any limit
 *    → Surface value and suggest Enterprise tier
 *
 * SAFETY GUARDRAILS:
 *    - Each org gets max 1 growth email per 21 days (configurable)
 *    - Respects unsubscribes and email preferences
 *    - All emails logged to revenueProtectionInterventions table
 *    - Win-back offers are configured ranges (never commits to specific pricing)
 *
 * Runs every 6 hours via setInterval in index.ts
 */

import { db } from "../db";
import { appOrigin } from "../utils/appOrigin";
import {
  organizations,
  teamMembers,
  leads,
  deals,
  revenueProtectionInterventions,
  subscriptionEvents,
  activityLog,
} from "@shared/schema";
import { eq, and, gte, lt, lte, desc, count, sql, not, isNull, ne } from "drizzle-orm";
import { subDays, subHours, addDays, format, differenceInDays } from "date-fns";
import { emailService, type EmailResult } from "../services/emailService";
import { PLAN_LIMITS } from "../services/planLimits";
import { isOnTrial } from "../services/effectiveTier";
import { routeComplexTask } from "../services/aiRouter";
import {
  REFERRAL_REWARD_CENTS,
  REFERRAL_ANNUAL_BONUS_CENTS,
  REFERRAL_RETENTION_HOLD_DAYS,
  REFERRAL_MILESTONES,
} from "../services/referralReward";
import { logger } from "../utils/logger";
import { orgMayActFilter } from "../services/orgOperating";
import { clock } from "../utils/clock";
import { tierDisplayName } from "@shared/billing/plan-limit-copy";
import { closestPlanLimit, planAllowance } from "../services/planLimits";

// ─────────────────────────────────────────────────────────────────────────────
// Config
// ─────────────────────────────────────────────────────────────────────────────

const CONFIG = {
  // Minimum days between growth emails per org
  MIN_DAYS_BETWEEN_EMAILS: parseInt(process.env.GROWTH_EMAIL_COOLDOWN_DAYS || "21"),

  // Win-back sequence: days after cancellation to send each touch
  WIN_BACK_TOUCH_1_DAYS: 7,
  WIN_BACK_TOUCH_2_DAYS: 30,
  WIN_BACK_TOUCH_3_DAYS: 60,

  // Upsell: what % of limit usage triggers upgrade invitation
  UPSELL_TRIGGER_PCT: 0.80, // 80%

  // Power user threshold for referral program invitation
  POWER_USER_ACTIVITY_DAYS: 30,
  POWER_USER_MIN_ACTIONS: 50,

  // P1-2 / CR-047 (E-47 hold, enforced in code): referral invites are
  // DISARMED unless a founder explicitly re-arms them. Default off — the
  // 6-hourly run must never again email referral terms on its own motion.
  REFERRAL_INVITES_ENABLED: process.env.GROWTH_REFERRAL_INVITES_ENABLED === "true",

  // Re-engagement: days of inactivity before re-engagement email
  REENGAGEMENT_DAYS: 14,

  APP_URL: appOrigin(),
};

// Plan limits for upsell detection — now imported rather than declared here,
// so the founder's "approaching plan limits" indicator and this upsell email
// cannot disagree about what a limit is. See server/services/planLimits.ts.

// ─────────────────────────────────────────────────────────────────────────────
// Rate limiting: check if org received a growth email recently
// ─────────────────────────────────────────────────────────────────────────────

async function wasRecentlyEmailed(orgId: number): Promise<boolean> {
  const since = subDays(clock.now(), CONFIG.MIN_DAYS_BETWEEN_EMAILS);
  const recent = await db.select({ c: count() })
    .from(revenueProtectionInterventions)
    .where(and(
      eq(revenueProtectionInterventions.organizationId, orgId),
      gte(revenueProtectionInterventions.createdAt, since),
      sql`intervention_type LIKE 'growth_%'`,
    ));
  return Number(recent[0]?.c || 0) > 0;
}

/**
 * A refused send answers `success: false`; it does not throw. Without this it
 * was logged as sent and started the wait before the next email. Throwing lands
 * in each sender's own catch: nothing is logged, and the next run tries again.
 */
function requireSent(result: EmailResult): void {
  if (!result.success) throw new Error(result.error ?? "the email was not sent");
}

async function logGrowthEmail(orgId: number, type: string, notes: string): Promise<void> {
  try {
    await db.insert(revenueProtectionInterventions).values({
      organizationId: orgId,
      interventionType: type,
      status: "sent",
      triggeredBy: "growth_automation",
      notes,
    } as any);
  } catch (err: any) {
    logger.warn(`[GrowthAutomation] Failed to log intervention`, { metadata: { detail: err.message } });
  }
}

async function getOwnerEmail(orgId: number): Promise<{ email: string; name: string } | null> {
  const [owner] = await db.select({ email: teamMembers.email, name: teamMembers.displayName })
    .from(teamMembers)
    .where(and(eq(teamMembers.organizationId, orgId), eq(teamMembers.role, "owner")))
    .limit(1);
  if (owner?.email) return { email: owner.email, name: owner.name || owner.email.split("@")[0] };

  const [org] = await db.select({ contactEmail: (organizations as any).contactEmail, name: organizations.name })
    .from(organizations)
    .where(eq(organizations.id, orgId))
    .limit(1);
  if ((org as any)?.contactEmail) return { email: (org as any).contactEmail, name: org?.name || "Investor" };
  return null;
}

// ─────────────────────────────────────────────────────────────────────────────
// 1. Upsell Engine
// ─────────────────────────────────────────────────────────────────────────────

async function runUpsellEngine(): Promise<{ sent: number }> {
  let sent = 0;

  const upgradeableTiers = ["free", "starter", "pro"];
  const orgs = await db.select({
    id: organizations.id,
    name: organizations.name,
    tier: organizations.subscriptionTier,
    trialEndsAt: organizations.trialEndsAt,
    status: organizations.subscriptionStatus,
  }).from(organizations)
    .where(and(
      orgMayActFilter(),
      sql`subscription_tier IN ('free', 'starter', 'pro')`,
    ))
    .limit(200);

  for (const org of orgs) {
    if (await wasRecentlyEmailed(org.id)) continue;

    // This email says "you've used X% of your Free plan" and that new records
    // stop at 100%. During a trial Pro's limits apply, so both would be false.
    if (isOnTrial({ subscriptionTier: org.tier, trialEndsAt: org.trialEndsAt })) continue;

    const limits = PLAN_LIMITS[org.tier as string];
    if (!limits) continue;

    // The cap and the count the product itself refuses the next record on.
    const closest = await closestPlanLimit(org.id);
    if (!closest || closest.usage < CONFIG.UPSELL_TRIGGER_PCT) continue;

    const contact = await getOwnerEmail(org.id);
    if (!contact) continue;

    const hitResource = closest.resource;
    const usagePct = Math.round(closest.usage * 100);
    const nextTier = tierDisplayName(limits.nextTier);
    // /settings/billing is not a page; billing is a section of Settings.
    const billingUrl = `${CONFIG.APP_URL}/settings#billing`;

    try {
      const result = await emailService.sendEmail({
        to: contact.email,
        organizationId: org.id,
        subject: `You've used ${usagePct}% of your ${limits.name} plan's ${hitResource} — here's what's next`,
        html: `<div style="font-family:sans-serif;max-width:600px;margin:0 auto;padding:20px;color:#1a1a1a;">
          <h2 style="color:#1e3a5f;">You're scaling fast, ${contact.name}</h2>
          <p>Your RangeMeridian account has ${closest.current.toLocaleString("en-US")} of the ${closest.limit.toLocaleString("en-US")} ${hitResource} your ${limits.name} plan allows (<strong>${usagePct}%</strong>).</p>
          <p>At the limit, you can't add new ${hitResource} until you upgrade or delete some.</p>
          <div style="background:#f8fafc;border:1px solid #e2e8f0;border-radius:8px;padding:16px;margin:20px 0;">
            <p style="margin:0;font-size:14px;color:#374151;">${nextTier} allows ${planAllowance(limits.nextTier)}.</p>
          </div>
          <div style="text-align:center;margin:24px 0;">
            <a href="${billingUrl}" style="background:#1e3a5f;color:white;padding:12px 28px;border-radius:8px;text-decoration:none;font-weight:600;font-size:15px;">Upgrade to ${nextTier} →</a>
          </div>
          <p style="color:#9ca3af;font-size:12px;">Questions? Just reply to this email — we're here to help.</p>
        </div>`,
        text: `You have ${closest.current.toLocaleString("en-US")} of the ${closest.limit.toLocaleString("en-US")} ${hitResource} your ${limits.name} plan allows (${usagePct}%). ${nextTier} allows ${planAllowance(limits.nextTier)}. ${billingUrl}`,
      });
      requireSent(result);
      await logGrowthEmail(org.id, `growth_upsell_${limits.nextTier}`, `Sent upsell email at ${usagePct}% ${hitResource} usage`);
      sent++;
    } catch (err: any) {
      logger.warn(`[GrowthAutomation] Upsell email failed for org ${org.id}`, { metadata: { detail: err.message } });
    }
  }

  return { sent };
}

// ─────────────────────────────────────────────────────────────────────────────
// 2. Win-Back Engine
// ─────────────────────────────────────────────────────────────────────────────

async function runWinBackEngine(): Promise<{ sent: number }> {
  let sent = 0;
  const now = clock.now();

  // Find orgs that cancelled in the last 90 days
  const cancelledOrgs = await db.select({
    orgId: subscriptionEvents.organizationId,
    cancelledAt: subscriptionEvents.createdAt,
  }).from(subscriptionEvents)
    .where(and(
      eq(subscriptionEvents.eventType, "subscription_cancelled"),
      gte(subscriptionEvents.createdAt, subDays(now, 90)),
    ))
    .limit(100);

  for (const { orgId, cancelledAt } of cancelledOrgs) {
    if (!orgId || !cancelledAt) continue;
    if (await wasRecentlyEmailed(orgId)) continue;

    const daysSinceCancel = differenceInDays(now, new Date(cancelledAt));

    // Determine which touch to send
    let touchNumber: number | null = null;
    let touchType = "";

    const touch1Sent = await db.select({ c: count() }).from(revenueProtectionInterventions)
      .where(and(eq(revenueProtectionInterventions.organizationId, orgId), sql`intervention_type = 'growth_winback_1'`));
    const touch2Sent = await db.select({ c: count() }).from(revenueProtectionInterventions)
      .where(and(eq(revenueProtectionInterventions.organizationId, orgId), sql`intervention_type = 'growth_winback_2'`));
    const touch3Sent = await db.select({ c: count() }).from(revenueProtectionInterventions)
      .where(and(eq(revenueProtectionInterventions.organizationId, orgId), sql`intervention_type = 'growth_winback_3'`));

    if (daysSinceCancel >= CONFIG.WIN_BACK_TOUCH_3_DAYS && Number(touch3Sent[0]?.c || 0) === 0) {
      touchNumber = 3; touchType = "growth_winback_3";
    } else if (daysSinceCancel >= CONFIG.WIN_BACK_TOUCH_2_DAYS && Number(touch2Sent[0]?.c || 0) === 0) {
      touchNumber = 2; touchType = "growth_winback_2";
    } else if (daysSinceCancel >= CONFIG.WIN_BACK_TOUCH_1_DAYS && Number(touch1Sent[0]?.c || 0) === 0) {
      touchNumber = 1; touchType = "growth_winback_1";
    }

    if (!touchNumber) continue;

    const contact = await getOwnerEmail(orgId);
    if (!contact) continue;

    const [org] = await db.select({ name: organizations.name })
      .from(organizations).where(eq(organizations.id, orgId)).limit(1);

    try {
      let subject: string, htmlBody: string, textBody: string;

      if (touchNumber === 1) {
        subject = "We noticed you left — here's what's changed";
        htmlBody = `<div style="font-family:sans-serif;max-width:600px;margin:0 auto;padding:20px;">
          <h2 style="color:#1e3a5f;">Hey ${contact.name},</h2>
          <p>We noticed your RangeMeridian account isn't active anymore — and we wanted to reach out personally.</p>
          <p>We've shipped several features recently that might change things for you:</p>
          <ul style="line-height:1.8;color:#374151;">
            <li><strong>Morning briefings</strong> — your pipeline, summarised for your morning review</li>
            <li><strong>5-touch follow-up automation</strong> — never let a lead go cold again</li>
            <li><strong>Seller-financed note tracking</strong> — complete note servicing dashboard</li>
          </ul>
          <p>If something wasn't working right when you left, I'd genuinely like to know — just reply.</p>
          <div style="text-align:center;margin:24px 0;">
            <a href="${CONFIG.APP_URL}" style="background:#1e3a5f;color:white;padding:12px 28px;border-radius:8px;text-decoration:none;font-weight:600;">See what's new →</a>
          </div>
        </div>`;
        textBody = `Hey ${contact.name}, we noticed you left RangeMeridian. We've added a lot — would love to show you what's changed. ${CONFIG.APP_URL}`;

      } else if (touchNumber === 2) {
        subject = "RangeMeridian product update — new features you might have missed";
        htmlBody = `<div style="font-family:sans-serif;max-width:600px;margin:0 auto;padding:20px;">
          <h2 style="color:#1e3a5f;">Product Update for ${contact.name}</h2>
          <p>It's been about a month since you left RangeMeridian. We wanted to share what we've been building:</p>
          <ul style="line-height:1.8;color:#374151;">
            <li><strong>Offline field maps</strong> — save the area around a parcel before a field visit</li>
          </ul>
          <p>The platform is genuinely different from what you saw. If timing just wasn't right before, we'd love another shot.</p>
          <div style="text-align:center;margin:24px 0;">
            <a href="${CONFIG.APP_URL}" style="background:#1e3a5f;color:white;padding:12px 28px;border-radius:8px;text-decoration:none;font-weight:600;">Take a look →</a>
          </div>
        </div>`;
        textBody = `RangeMeridian product update for ${contact.name}. We've built a lot since you left. ${CONFIG.APP_URL}`;

      } else {
        // Touch 3 — final touch, 60 days post-cancel
        subject = "Last note from RangeMeridian — a special offer";
        htmlBody = `<div style="font-family:sans-serif;max-width:600px;margin:0 auto;padding:20px;">
          <h2 style="color:#1e3a5f;">Hey ${contact.name},</h2>
          <p>This is our last outreach — promise.</p>
          <p>You left RangeMeridian about two months ago. We've been thinking about what we could have done better for you, and we'd genuinely appreciate knowing.</p>
          <p>If you want to come back, reply to this email and we'll work something out. We're flexible for the right customers.</p>
          <p>If we're not the right fit, that's okay too. We wish you the best with your land investing journey.</p>
          <p style="margin-top:24px;">— The RangeMeridian Team</p>
        </div>`;
        textBody = `Last note from RangeMeridian. We'd love to have you back — reply to this email if you want to reconnect.`;
      }

      const result = await emailService.sendEmail({ to: contact.email, organizationId: orgId, subject, html: htmlBody, text: textBody });
      requireSent(result);
      await logGrowthEmail(orgId, touchType, `Win-back touch ${touchNumber} sent (${daysSinceCancel}d post-cancel)`);
      sent++;
    } catch (err: any) {
      logger.warn(`[GrowthAutomation] Win-back email failed for org ${orgId}`, { metadata: { detail: err.message } });
    }
  }

  return { sent };
}

// ─────────────────────────────────────────────────────────────────────────────
// 3. Referral Activation
// ─────────────────────────────────────────────────────────────────────────────

async function runReferralActivation(): Promise<{ sent: number }> {
  // DISARMED (P1-2 / CR-047): this invite previously promised "1 month free
  // for every paying referral" and "20% off their first 3 months" — neither
  // exists in the one real program (server/services/referralReward.ts), and
  // its CTA linked to a /referrals route that does not exist. The send is
  // off by default; the copy below states the machine's actual terms,
  // interpolated from its constants, so if a founder re-arms the send
  // (GROWTH_REFERRAL_INVITES_ENABLED=true) it can only tell the truth.
  if (!CONFIG.REFERRAL_INVITES_ENABLED) {
    logger.info("[GrowthAutomation] Referral invites disarmed (P1-2/CR-047) — skipping referral activation");
    return { sent: 0 };
  }

  let sent = 0;
  const since = subDays(clock.now(), CONFIG.POWER_USER_ACTIVITY_DAYS);

  // The one real program, in the machine's own numbers (referralReward.ts):
  // referee $49 at first paid invoice; referrer $49 after the 30-day
  // retention hold ($98 total when the referee bills annually); milestone
  // bonuses at the 5th / 10th lifetime conversion. Credits apply to RangeMeridian
  // invoices only. Never restate these as literals — derive them.
  const rewardUsd = `$${Math.round(REFERRAL_REWARD_CENTS / 100)}`;
  const annualTotalUsd = `$${Math.round((REFERRAL_REWARD_CENTS + REFERRAL_ANNUAL_BONUS_CENTS) / 100)}`;
  const milestoneCopy = Object.entries(REFERRAL_MILESTONES)
    .map(([n, cents]) => `$${Math.round(cents / 100)} at your ${n}th converted referral`)
    .join(", ");

  // Find power users: paying, active, high activity, not recently emailed about referrals
  const powerUsers = await db.select({
    orgId: organizations.id,
    orgName: organizations.name,
    tier: organizations.subscriptionTier,
    activityCount: count(activityLog.id),
  }).from(organizations)
    .leftJoin(activityLog, and(
      eq(activityLog.organizationId, organizations.id),
      gte(activityLog.createdAt, since),
    ))
    .where(and(
      orgMayActFilter(),
      sql`subscription_tier NOT IN ('free')`,
    ))
    .groupBy(organizations.id, organizations.name, organizations.subscriptionTier)
    .having(sql`count(${activityLog.id}) >= ${CONFIG.POWER_USER_MIN_ACTIONS}`)
    .orderBy(desc(count(activityLog.id)))
    .limit(20);

  for (const user of powerUsers) {
    if (await wasRecentlyEmailed(user.orgId)) continue;

    // Check if already invited to referral program
    const alreadyInvited = await db.select({ c: count() })
      .from(revenueProtectionInterventions)
      .where(and(
        eq(revenueProtectionInterventions.organizationId, user.orgId),
        sql`intervention_type = 'growth_referral_invite'`,
      ));
    if (Number(alreadyInvited[0]?.c || 0) > 0) continue;

    const contact = await getOwnerEmail(user.orgId);
    if (!contact) continue;

    try {
      const result = await emailService.sendEmail({
        to: contact.email,
        organizationId: user.orgId,
        subject: "You've been active — want to earn rewards for it?",
        html: `<div style="font-family:sans-serif;max-width:600px;margin:0 auto;padding:20px;">
          <h2 style="color:#1e3a5f;">Hey ${contact.name},</h2>
          <p>You're one of our most active users — ${user.activityCount}+ actions in the last 30 days. We notice these things.</p>
          <p>We wanted you to know about our referral program — here are its exact terms:</p>
          <div style="background:#f8fafc;border:1px solid #e2e8f0;border-radius:8px;padding:16px;margin:20px 0;">
            <h3 style="margin:0 0 8px;color:#374151;">Refer a Land Investor, earn rewards:</h3>
            <ul style="color:#374151;font-size:14px;line-height:1.8;margin:0;padding-left:20px;">
              <li>Your referral gets a <strong>${rewardUsd} account credit</strong> when their first paid invoice lands</li>
              <li>You get a <strong>${rewardUsd} account credit</strong> once they've stayed a subscriber for ${REFERRAL_RETENTION_HOLD_DAYS} days (${annualTotalUsd} total if they chose annual billing)</li>
              <li>Bonus credits: ${milestoneCopy} — and no limit on how many people you refer</li>
              <li>Credits apply to RangeMeridian invoices only</li>
            </ul>
          </div>
          <p>If you know other Land Investors who'd benefit from RangeMeridian, we'd love the introduction.</p>
          <div style="text-align:center;margin:24px 0;">
            <a href="${CONFIG.APP_URL}/settings?tab=account" style="background:#059669;color:white;padding:12px 28px;border-radius:8px;text-decoration:none;font-weight:600;">Get your referral link →</a>
          </div>
          <p style="color:#9ca3af;font-size:12px;">Questions? Just reply — I'm a real person.</p>
        </div>`,
        text: `Hey ${contact.name}, you're one of our most active users. Our referral program pays a ${rewardUsd} account credit to your referral at their first paid invoice, and ${rewardUsd} to you once they've stayed a subscriber for ${REFERRAL_RETENTION_HOLD_DAYS} days. Get your link: ${CONFIG.APP_URL}/settings?tab=account`,
      });
      requireSent(result);
      await logGrowthEmail(user.orgId, "growth_referral_invite", `Referral program invitation sent to power user (${user.activityCount} actions/30d)`);
      sent++;
    } catch (err: any) {
      logger.warn(`[GrowthAutomation] Referral email failed for org ${user.orgId}`, { metadata: { detail: err.message } });
    }
  }

  return { sent };
}

// ─────────────────────────────────────────────────────────────────────────────
// 4. Engagement Reactivation
// ─────────────────────────────────────────────────────────────────────────────

async function runEngagementReactivation(): Promise<{ sent: number }> {
  let sent = 0;

  // Find paying orgs with no recent activity
  const inactiveOrgs = await db.select({
    orgId: organizations.id,
    orgName: organizations.name,
    tier: organizations.subscriptionTier,
  }).from(organizations)
    .where(and(
      orgMayActFilter(),
      sql`subscription_tier NOT IN ('free')`,
    ))
    .limit(100);

  for (const org of inactiveOrgs) {
    if (await wasRecentlyEmailed(org.orgId)) continue;

    // Check last activity
    const [lastActivity] = await db.select({ lastAt: sql<string>`max(created_at)` })
      .from(activityLog)
      .where(eq(activityLog.organizationId, org.orgId));

    if (!lastActivity?.lastAt) continue;
    const daysSinceActivity = differenceInDays(clock.now(), new Date(lastActivity.lastAt));
    if (daysSinceActivity < CONFIG.REENGAGEMENT_DAYS) continue;

    // Get their specific data to personalize
    const [hotLeads, expiringDeals, activeNotes] = await Promise.all([
      db.select({ c: count() }).from(leads).where(and(
        eq(leads.organizationId, org.orgId),
        sql`score >= 75`,
        // W3.4: "active" is never a written lead status — in-play means
        // not closed/dead (the old filter always counted zero hot leads).
        sql`${leads.status} NOT IN ('closed', 'dead')`,
        isNull(leads.deletedAt),
      )),
      db.select({ c: count() }).from(deals).where(and(
        eq(deals.organizationId, org.orgId),
        sql`status IN ('offer_sent', 'negotiating')`,
      )),
      db.select({ c: count() }).from(sql`notes`).where(
        sql`organization_id = ${org.orgId} AND status = 'active'`,
      ).catch(() => [{ c: 0 }]),
    ]);

    const hotLeadCount = Number(hotLeads[0]?.c || 0);
    const expiringDealCount = Number(expiringDeals[0]?.c || 0);

    if (hotLeadCount === 0 && expiringDealCount === 0) continue; // nothing to surface

    const contact = await getOwnerEmail(org.orgId);
    if (!contact) continue;

    const urgentItems: string[] = [];
    if (hotLeadCount > 0) urgentItems.push(`${hotLeadCount} hot lead(s) waiting for contact`);
    if (expiringDealCount > 0) urgentItems.push(`${expiringDealCount} deal(s) in negotiation — response pending`);

    try {
      const result = await emailService.sendEmail({
        to: contact.email,
        organizationId: org.orgId,
        subject: `${urgentItems.length} item(s) need your attention in RangeMeridian`,
        html: `<div style="font-family:sans-serif;max-width:600px;margin:0 auto;padding:20px;">
          <h2 style="color:#1e3a5f;">Hey ${contact.name},</h2>
          <p>It's been ${daysSinceActivity} days since the last activity in your account, and a few things have been piling up:</p>
          <ul style="line-height:1.8;color:#374151;">
            ${urgentItems.map(i => `<li><strong>${i}</strong></li>`).join("")}
          </ul>
          <p>Hot leads go cold fast. Deals go stale. We wanted to make sure these didn't slip through the cracks.</p>
          <div style="text-align:center;margin:24px 0;">
            <a href="${CONFIG.APP_URL}/dashboard" style="background:#1e3a5f;color:white;padding:12px 28px;border-radius:8px;text-decoration:none;font-weight:600;">Open RangeMeridian →</a>
          </div>
        </div>`,
        text: `Hey ${contact.name}, ${daysSinceActivity} days since the last activity in your account: ${urgentItems.join("; ")}. Log in: ${CONFIG.APP_URL}`,
      });
      requireSent(result);
      await logGrowthEmail(org.orgId, "growth_reengagement", `Re-engagement sent (${daysSinceActivity}d inactive, ${hotLeadCount} hot leads, ${expiringDealCount} expiring deals)`);
      sent++;
    } catch (err: any) {
      logger.warn(`[GrowthAutomation] Reengagement email failed for org ${org.orgId}`, { metadata: { detail: err.message } });
    }
  }

  return { sent };
}

// ─────────────────────────────────────────────────────────────────────────────
// 5. Churn Risk Intervention Engine
//    Uses the existing customerHealthScoring system to run daily health checks
//    and trigger tiered interventions based on churn risk score.
// ─────────────────────────────────────────────────────────────────────────────

async function runChurnRiskInterventions(): Promise<{ reengaged: number; alerted: number; saveOffers: number }> {
  let reengaged = 0, alerted = 0, saveOffers = 0;

  const { getAllCustomerHealth } = await import("../services/customerHealthScoring");
  const allHealth = await getAllCustomerHealth(200);

  for (const health of allHealth) {
    const orgId = health.orgId;
    // churnRisk is 0-100 where higher = more risk
    const risk = health.churnRisk;

    // Update the churnRiskScore field on the organizations table
    await db.update(organizations)
      .set({ churnRiskScore: risk, churnRiskUpdatedAt: clock.now() } as any)
      .where(eq(organizations.id, orgId));

    // Tier 1: score >= 70 — send re-engagement email
    if (risk >= 70 && risk < 85) {
      if (await wasRecentlyEmailed(orgId)) continue;
      const contact = await getOwnerEmail(orgId);
      if (!contact) continue;

      try {
        const result = await emailService.sendEmail({
          to: contact.email,
          organizationId: orgId,
          subject: `${contact.name}, your RangeMeridian account needs attention`,
          html: `<div style="font-family:sans-serif;max-width:600px;margin:0 auto;padding:20px;color:#1a1a1a;">
            <h2 style="color:#1e3a5f;">We want to make sure you're getting value</h2>
            <p>Hi ${contact.name},</p>
            <p>We noticed your activity on RangeMeridian has slowed down recently. We want to make sure you're getting the most out of the platform.</p>
            <p>Here are a few things you might not have tried yet:</p>
            <ul style="line-height:1.8;color:#374151;">
              <li><strong>Pax</strong> — drafts your replies and follow-ups for your approval</li>
              <li><strong>Automated follow-ups</strong> — never let a lead go cold</li>
            </ul>
            <div style="text-align:center;margin:24px 0;">
              <a href="${CONFIG.APP_URL}/dashboard" style="background:#1e3a5f;color:white;padding:12px 28px;border-radius:8px;text-decoration:none;font-weight:600;">Log back in</a>
            </div>
            <p style="color:#6b7280;font-size:13px;">Questions or feedback? Just reply to this email.</p>
          </div>`,
          text: `Hi ${contact.name}, your RangeMeridian activity has slowed down. Log back in to see what's new: ${CONFIG.APP_URL}/dashboard`,
        });
        requireSent(result);
        await logGrowthEmail(orgId, "growth_churn_reengagement", `Churn re-engagement sent (risk score: ${risk})`);
        reengaged++;
      } catch (err: any) {
        logger.warn(`[GrowthAutomation] Churn re-engagement failed for org ${orgId}`, { metadata: { detail: err.message } });
      }
    }

    // Tier 2: score >= 85 — log high-priority system alert
    if (risk >= 85) {
      try {
        const { systemAlerts } = await import("@shared/schema");
        const { isNull } = await import("drizzle-orm");

        // Check for existing unresolved alert
        const [existing] = await db.select({ id: systemAlerts.id })
          .from(systemAlerts)
          .where(and(
            eq(systemAlerts.organizationId, orgId),
            sql`type = 'churn_risk'`,
            isNull(systemAlerts.resolvedAt),
          ))
          .limit(1);

        if (!existing) {
          await db.insert(systemAlerts).values({
            organizationId: orgId,
            type: "churn_risk" as any,
            severity: "critical",
            title: `High churn risk: ${health.orgName}`,
            message: `Organization "${health.orgName}" has a churn risk score of ${risk}/100. Health score: ${health.healthScore}/100 (${health.trend}). ${health.details.plan} plan, last login ${health.details.daysSinceLastLogin} days ago.`,
            metadata: { riskScore: risk, healthScore: health.healthScore, trend: health.trend },
          });
          alerted++;
        }
      } catch (err: any) {
        logger.warn(`[GrowthAutomation] Churn alert failed for org ${orgId}`, { metadata: { detail: err.message } });
      }
    }

    // Tier 3: score >= 95 — trigger special save offer
    if (risk >= 95) {
      if (await wasRecentlyEmailed(orgId)) continue;
      const contact = await getOwnerEmail(orgId);
      if (!contact) continue;

      try {
        const result = await emailService.sendEmail({
          to: contact.email,
          organizationId: orgId,
          subject: `${contact.name}, we'd like to hear how RangeMeridian is working for you`,
          html: `<div style="font-family:sans-serif;max-width:600px;margin:0 auto;padding:20px;color:#1a1a1a;">
            <h2 style="color:#1e3a5f;">We value you as a customer</h2>
            <p>Hi ${contact.name},</p>
            <p>We noticed you haven't been using RangeMeridian as much lately, and we want to make sure we're the right fit for your business.</p>
            <p>If there's something that's not working for you, we genuinely want to know. Reply to this email and we'll work with you personally.</p>
            <div style="text-align:center;margin:24px 0;">
              <a href="${CONFIG.APP_URL}/dashboard" style="background:#1e3a5f;color:white;padding:12px 28px;border-radius:8px;text-decoration:none;font-weight:600;">Log back in</a>
            </div>
          </div>`,
          text: `Hi ${contact.name}, we noticed you haven't been using RangeMeridian as much lately. If something isn't working for you, reply to this email and tell us. ${CONFIG.APP_URL}/dashboard`,
        });
        requireSent(result);
        await logGrowthEmail(orgId, "growth_churn_save_offer", `Save offer sent (risk score: ${risk}, health: ${health.healthScore})`);
        saveOffers++;
      } catch (err: any) {
        logger.warn(`[GrowthAutomation] Save offer failed for org ${orgId}`, { metadata: { detail: err.message } });
      }
    }
  }

  return { reengaged, alerted, saveOffers };
}

// ─────────────────────────────────────────────────────────────────────────────
// Main orchestrator
// ─────────────────────────────────────────────────────────────────────────────

export interface GrowthAutomationResult {
  runAt: Date;
  upsellSent: number;
  winBackSent: number;
  referralSent: number;
  reengagementSent: number;
  churnReengaged: number;
  churnAlerted: number;
  churnSaveOffers: number;
  totalEmailsSent: number;
}

export async function runGrowthAutomation(): Promise<GrowthAutomationResult> {
  const runAt = clock.now();
  logger.info("[GrowthAutomation] Starting growth automation run...");

  const [upsell, winBack, referral, reengagement, churnRisk] = await Promise.allSettled([
    runUpsellEngine(),
    runWinBackEngine(),
    runReferralActivation(),
    runEngagementReactivation(),
    runChurnRiskInterventions(),
  ]);

  const result: GrowthAutomationResult = {
    runAt,
    upsellSent: upsell.status === "fulfilled" ? upsell.value.sent : 0,
    winBackSent: winBack.status === "fulfilled" ? winBack.value.sent : 0,
    referralSent: referral.status === "fulfilled" ? referral.value.sent : 0,
    reengagementSent: reengagement.status === "fulfilled" ? reengagement.value.sent : 0,
    churnReengaged: churnRisk.status === "fulfilled" ? churnRisk.value.reengaged : 0,
    churnAlerted: churnRisk.status === "fulfilled" ? churnRisk.value.alerted : 0,
    churnSaveOffers: churnRisk.status === "fulfilled" ? churnRisk.value.saveOffers : 0,
    totalEmailsSent: 0,
  };
  result.totalEmailsSent = result.upsellSent + result.winBackSent + result.referralSent +
    result.reengagementSent + result.churnReengaged + result.churnSaveOffers;

  logger.info(`[GrowthAutomation] Complete: ${result.totalEmailsSent} total emails — ` +
    `upsell: ${result.upsellSent}, win-back: ${result.winBackSent}, referral: ${result.referralSent}, ` +
    `re-engagement: ${result.reengagementSent}, churn-reengagement: ${result.churnReengaged}, ` +
    `churn-alerts: ${result.churnAlerted}, save-offers: ${result.churnSaveOffers}`);

  return result;
}
