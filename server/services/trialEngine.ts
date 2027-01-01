/**
 * Pillar E / E1 — Trial-to-paid conversion automation.
 *
 * Runs hourly through the working day. For each org with a trial in the conversion window:
 *
 *   - 24h before trial end: send "trial ending tomorrow" nudge
 *   - After trial end (three days at most): send "trial ended" follow-up
 *
 * Each touch is idempotent via subscriptionHistory rows so we never
 * double-send. The actual email goes through the existing email registry
 * (services/emailRegistry.ts); this module is just the trigger + dedup
 * logic.
 *
 * Conversion-rate measurement: subscriptionHistory.eventType already
 * captures upgrade events. The cohort of orgs we touched divided by
 * the cohort that converted within 14 days = trial→paid rate.
 */

import { db } from "../db";
import { organizations, subscriptionHistory, users } from "@shared/schema";
import { and, eq, gte, inArray, isNotNull, isNull, lte, or, sql } from "drizzle-orm";
import { logger } from "../utils/logger";
import { clock } from "../utils/clock";

const REMINDER_EVENT = "trial_ending_reminder_sent";
const EXPIRED_EVENT = "trial_ended_followup_sent";
/** The owner opted out of these emails: there is nothing to retry. */
const OPTED_OUT_EVENT = "trial_notice_opted_out";

export interface TrialEngineResult {
  remindersSent: number;
  followupsSent: number;
  skipped: number;
}

/**
 * Has the org already received a given lifecycle email in the last 7 days (or
 * opted out of it)? The job runs every hour of the working day, so this is what
 * keeps it to one notice. A row an older version wrote for a send that failed
 * (`sent: false`) is not a notice received.
 */
async function alreadyTouched(orgId: number, eventType: string): Promise<boolean> {
  const cutoff = new Date(clock.nowMs() - 7 * 24 * 60 * 60 * 1000);
  const [row] = await db
    .select({ id: subscriptionHistory.id })
    .from(subscriptionHistory)
    .where(
      and(
        eq(subscriptionHistory.organizationId, orgId),
        or(
          and(
            eq(subscriptionHistory.eventType, eventType),
            sql`${subscriptionHistory.metadata}->>'sent' IS DISTINCT FROM 'false'`,
          ),
          and(
            eq(subscriptionHistory.eventType, OPTED_OUT_EVENT),
            sql`${subscriptionHistory.metadata}->>'notice' = ${eventType}`,
          ),
        ),
        gte(subscriptionHistory.eventAt, cutoff),
      ),
    )
    .limit(1);
  return Boolean(row);
}

/**
 * Records that we sent a given lifecycle email. Uses subscriptionHistory
 * as the dedup ledger so the trial engine doesn't need its own table.
 */
async function recordTouch(
  orgId: number,
  eventType: string,
  metadata: Record<string, unknown>,
): Promise<void> {
  await db.insert(subscriptionHistory).values({
    organizationId: orgId,
    eventType,
    eventAt: clock.now(),
    metadata,
  });
}

/** The org owner's address (organizations.owner_id is the users.id of the owner). */
async function ownerOf(ownerId: string | null): Promise<{ email: string; firstName: string | null } | null> {
  if (!ownerId) return null;
  const [owner] = await db
    .select({ email: users.email, firstName: users.firstName })
    .from(users)
    .where(eq(users.id, ownerId))
    .limit(1);
  return owner?.email ? { email: owner.email, firstName: owner.firstName ?? null } : null;
}

/**
 * Sends one trial notice through the typed email registry, the existing path
 * for AcreOS's own lifecycle mail: it checks the suppression list, adds the
 * unsubscribe footer, applies the send limits and logs the attempt. Imported
 * lazily so the engine does not load the mail transport until it has a send.
 *
 * `sent` is what the registry reports, never assumed. This used to look for a
 * `queueGrowthEmail` in jobs/growthAutomation that has never existed, so no
 * trial notice was ever sent.
 */
async function sendTrialEmail(
  org: { id: number; ownerId: string | null },
  kind: "trial_ending" | "trial_ended",
): Promise<{ sent: boolean; optedOut?: boolean; reason?: string }> {
  try {
    const owner = await ownerOf(org.ownerId);
    if (!owner) return { sent: false, reason: "no email on file for the org owner" };
    const { sendRegisteredEmail } = await import("./emailRegistry");
    const firstName = owner.firstName ?? undefined;
    const options = { to: owner.email, organizationId: org.id, purpose: "system" as const };
    const result =
      kind === "trial_ending"
        ? await sendRegisteredEmail("trial_ending", { firstName, daysLeft: 1 }, options)
        : await sendRegisteredEmail("trial_ended", { firstName }, options);
    return result.success ? { sent: true } : { sent: false, optedOut: result.suppressed === true, reason: result.error ?? "not sent" };
  } catch (err) {
    return { sent: false, reason: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * Main entrypoint. Scans active trials, sends the appropriate touch,
 * records each in subscriptionHistory.
 */
/**
 * An org is "in a trial" when it is an in-app trial: getOrCreateOrg grants
 * those as subscription_status='active', tier 'free', with trial_ends_at set
 * and no Stripe subscription. The 'trialing' rows are ones an older startTrial
 * wrote. An org with a Stripe subscription is never in either cohort: these
 * notices say "choose a plan" and "you are on Free now", and it has a plan.
 */
// Built on call, not at module load: a module-level predicate reads
// `organizations` during import, so any importer that receives the schema
// while it is still evaluating (shared/schema.ts and shared/schema/*.ts import
// each other) throws before a single trial is looked at.
function inAppTrial() {
  return and(
    eq(organizations.subscriptionStatus, "active"),
    or(isNull(organizations.subscriptionTier), eq(organizations.subscriptionTier, "free")),
    isNull(organizations.stripeSubscriptionId),
  );
}
function trialWithoutAPlan() {
  return or(
    inAppTrial(),
    and(
      inArray(organizations.subscriptionStatus, ["trialing", "trial"]),
      isNull(organizations.stripeSubscriptionId),
    ),
  );
}

export async function runTrialExpiryCycle(): Promise<TrialEngineResult> {
  const now = clock.now();
  const in24h = new Date(now.getTime() + 24 * 60 * 60 * 1000);
  // Three days back, so a notice that could not be sent the day the trial ended
  // (the email provider was down, the worker was restarting) still goes out.
  // alreadyTouched keeps it to one notice per org.
  const threeDaysAgo = new Date(now.getTime() - 3 * 24 * 60 * 60 * 1000);

  let remindersSent = 0;
  let followupsSent = 0;
  let skipped = 0;

  // ── Reminder cohort: trial ends in [now, now+24h] ────────────────────────
  const reminderRows = await db
    .select({
      id: organizations.id,
      ownerId: organizations.ownerId,
      trialEndsAt: organizations.trialEndsAt,
      subscriptionStatus: organizations.subscriptionStatus,
    })
    .from(organizations)
    .where(
      and(
        isNotNull(organizations.trialEndsAt),
        gte(organizations.trialEndsAt, now),
        lte(organizations.trialEndsAt, in24h),
        trialWithoutAPlan(),
      ),
    );

  for (const org of reminderRows) {
    if (await alreadyTouched(org.id, REMINDER_EVENT)) {
      skipped++;
      continue;
    }
    const result = await sendTrialEmail(org, "trial_ending");
    // Recorded only when it went. A failed send leaves no row, so the next run
    // tries again; an owner who opted out is not asked twice.
    if (result.optedOut) await recordTouch(org.id, OPTED_OUT_EVENT, { notice: REMINDER_EVENT });
    if (result.sent) {
      await recordTouch(org.id, REMINDER_EVENT, {
        sent: true,
        trialEndsAt: org.trialEndsAt?.toISOString() ?? null,
      });
      remindersSent++;
      logger.info("[trial-engine] reminder sent", {
        source: "trial-engine",
        metadata: { orgId: org.id, trialEndsAt: org.trialEndsAt?.toISOString() ?? null },
      });
    } else {
      logger.warn("[trial-engine] reminder send failed", {
        source: "trial-engine",
        metadata: { orgId: org.id, reason: result.reason ?? "unknown" },
      });
    }
  }

  // ── Followup cohort: trial ended in the last three days ──────────────────
  const followupRows = await db
    .select({
      id: organizations.id,
      ownerId: organizations.ownerId,
      trialEndsAt: organizations.trialEndsAt,
      subscriptionStatus: organizations.subscriptionStatus,
    })
    .from(organizations)
    .where(
      and(
        isNotNull(organizations.trialEndsAt),
        lte(organizations.trialEndsAt, now),
        gte(organizations.trialEndsAt, threeDaysAgo),
        trialWithoutAPlan(),
      ),
    );

  for (const org of followupRows) {
    if (await alreadyTouched(org.id, EXPIRED_EVENT)) {
      skipped++;
      continue;
    }
    const result = await sendTrialEmail(org, "trial_ended");
    // Recorded only when it went. A failed send leaves no row, so the next run
    // tries again; an owner who opted out is not asked twice.
    if (result.optedOut) await recordTouch(org.id, OPTED_OUT_EVENT, { notice: EXPIRED_EVENT });
    if (result.sent) {
      await recordTouch(org.id, EXPIRED_EVENT, {
        sent: true,
        trialEndsAt: org.trialEndsAt?.toISOString() ?? null,
      });
      followupsSent++;
      logger.info("[trial-engine] followup sent", {
        source: "trial-engine",
        metadata: { orgId: org.id, trialEndsAt: org.trialEndsAt?.toISOString() ?? null },
      });
    } else {
      logger.warn("[trial-engine] followup send failed", {
        source: "trial-engine",
        metadata: { orgId: org.id, reason: result.reason ?? "unknown" },
      });
    }
  }

  logger.info("[trial-engine] cycle complete", {
    source: "trial-engine",
    metadata: { remindersSent, followupsSent, skipped },
  });

  return { remindersSent, followupsSent, skipped };
}
