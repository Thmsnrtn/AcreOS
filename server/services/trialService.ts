import { db } from "../storage";
import { organizations } from "@shared/schema";
import { eq, and, lt, isNull } from "drizzle-orm";
import { logger } from "../utils/logger";
import { clock } from "../utils/clock";
import { isOnTrial } from "./effectiveTier";
import { isInTrialWindow } from "./trialWindow";
import { TrialAlreadyUsedError } from "./billing/billingRefusals";

const TRIAL_DURATION_DAYS = 14;

export interface TrialStatus {
  isTrialing: boolean;
  trialStartedAt: Date | null;
  trialEndsAt: Date | null;
  daysRemaining: number;
  trialUsed: boolean;
  eligible: boolean; // Can start a trial (hasn't used one yet)
}

/**
 * Computes trial status for an organization.
 */
export async function getTrialStatus(organizationId: number): Promise<TrialStatus> {
  const [org] = await db
    .select({
      trialStartedAt: organizations.trialStartedAt,
      trialEndsAt: organizations.trialEndsAt,
      trialUsed: organizations.trialUsed,
      subscriptionTier: organizations.subscriptionTier,
      subscriptionStatus: organizations.subscriptionStatus,
    })
    .from(organizations)
    .where(eq(organizations.id, organizationId));

  if (!org) {
    return { isTrialing: false, trialStartedAt: null, trialEndsAt: null, daysRemaining: 0, trialUsed: true, eligible: false };
  }

  const now = clock.now();
  // The in-app trial is stored as status 'active' on the free tier with the
  // window open (getOrCreateOrg), so status alone never finds it. An org that
  // bought a plan inside its window is a customer, not a trial.
  const isTrialing =
    isOnTrial(org) || (org.subscriptionStatus === "trialing" && isInTrialWindow(org.trialEndsAt));
  const daysRemaining = org.trialEndsAt
    ? Math.max(0, Math.ceil((org.trialEndsAt.getTime() - now.getTime()) / (1000 * 60 * 60 * 24)))
    : 0;

  return {
    isTrialing,
    trialStartedAt: org.trialStartedAt,
    trialEndsAt: org.trialEndsAt,
    daysRemaining: isTrialing ? daysRemaining : 0,
    trialUsed: org.trialUsed || false,
    // Either grant marker means the one trial was given (startTrial and
    // checkout refuse on both), so do not offer it again.
    eligible: !org.trialUsed && !org.trialStartedAt && org.subscriptionTier === "free",
  };
}

/**
 * Starts the org's one 14-day trial. Every trial is Pro (founder ruling 16),
 * and it is granted exactly as the org-creation grant is: the window opens and
 * the stored tier stays what it was, so effectiveTierFor answers Pro while the
 * credit pool, AI allowance and cost ceilings stay on the stored tier. It used
 * to store the paid tier itself, which would have handed a free org the plan's
 * whole AI allowance and credit pool. `_requestedTier` is accepted for the
 * route's existing body and does not change the grant.
 */
export async function startTrial(
  organizationId: number,
  _requestedTier?: "starter" | "pro",
): Promise<TrialStatus> {
  const status = await getTrialStatus(organizationId);
  // A15-09: refuse on ANY prior grant, not just the flag. Orgs created
  // before the creation grant learned to set trialUsed still carry a
  // granted trial as trialStartedAt with trialUsed=false; keying only on
  // the flag let them take a second full 14 days here.
  if (status.trialUsed || status.trialStartedAt) {
    throw new TrialAlreadyUsedError();
  }

  const now = clock.now();
  const endsAt = new Date(now.getTime() + TRIAL_DURATION_DAYS * 24 * 60 * 60 * 1000);

  await db
    .update(organizations)
    .set({
      trialStartedAt: now,
      trialEndsAt: endsAt,
      trialUsed: true,
    })
    .where(eq(organizations.id, organizationId));

  return {
    isTrialing: true,
    trialStartedAt: now,
    trialEndsAt: endsAt,
    daysRemaining: TRIAL_DURATION_DAYS,
    trialUsed: true,
    eligible: false,
  };
}

/**
 * Resets orgs that an older startTrial stored as 'trialing' on a paid tier
 * once their window has closed. An in-app trial granted today stores nothing
 * to undo: its window closing is enough (services/effectiveTier.ts).
 *
 * A Stripe-trialing subscriber is also status 'trialing', and can carry a
 * trial_ends_at from the org-creation grant that has passed. Stripe owns that
 * row (webhookHandlers), so an org with a subscription is never touched here.
 */
export async function expireTrials(): Promise<number> {
  const now = clock.now();

  const result = await db
    .update(organizations)
    .set({
      subscriptionTier: "free",
      subscriptionStatus: "active",
    })
    .where(
      and(
        eq(organizations.subscriptionStatus, "trialing"),
        isNull(organizations.stripeSubscriptionId),
        lt(organizations.trialEndsAt, now)
      )
    );

  const count = (result as any).rowCount ?? 0;
  if (count > 0) {
    logger.info(`[trialService] Expired ${count} trial(s)`);
  }
  return count;
}

export const trialService = {
  getTrialStatus,
  startTrial,
  expireTrials,
  TRIAL_DURATION_DAYS,
};
