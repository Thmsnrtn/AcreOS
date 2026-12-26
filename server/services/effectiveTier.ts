/**
 * Which tier's FEATURES and LIMITS an org has right now.
 *
 * Founder ruling 16 (2026-12-21): the 14-day trial is full Pro. While an
 * in-app trial window is open on a free org, features and limits are Pro's;
 * otherwise they are the stored tier's. Nothing is written when the window
 * closes: the next read simply answers "free" again.
 *
 * Use this for every feature or limit gate. Ruling 20 (2026-12-22) added two
 * that had been kept back: Pax runs on the model Pro gets, and the Free plan's
 * five-letter count does not apply during a trial (what a letter costs is still
 * the org's own provider account or purchased credits).
 *
 * Do NOT use it where AcreOS's own money is spent or counted ("capped
 * allowance or pass-through, never silently subsidized"):
 *   - the monthly credit pool, AI cost ceilings and spend rate limits stay on
 *     the STORED tier. A trial has caps of its own instead of Pro's allowance:
 *     $20 of AI for the whole trial (trialAiAllowance.ts), $2 of it a day
 *     (expensiveEndpointGuard and the Free cost ceiling), and $5 of other
 *     usage (credits.trialAllowanceRemaining);
 *   - MRR, unit economics, churn and founder reporting stay on the STORED
 *     tier, or a trial would be counted as a paying Pro customer.
 * tests/unit/effectiveTierReaders.test.ts holds the register of every reader
 * of the stored tier and fails on a new one that is in no class.
 */
import { limitsTierFor, type SubscriptionTier } from "@shared/billing/tier-limits";
import { isInTrialWindow } from "./trialWindow";

/** The tier a trial grants (founder ruling 16). */
const TRIAL_TIER: SubscriptionTier = "pro";

/**
 * `trialEndsAt` is required on purpose: a query that forgets to select it
 * should not compile, rather than quietly answer "free" during a trial.
 */
interface OrgTierState {
  subscriptionTier: string | null | undefined;
  trialEndsAt: Date | string | null | undefined;
}

/** A free org whose trial window is open. A paying org is never "on trial" here. */
export function isOnTrial(org: OrgTierState | null | undefined): boolean {
  return !!org && limitsTierFor(org.subscriptionTier) === "free" && isInTrialWindow(org.trialEndsAt);
}

/** THE tier for features and limits: Pro during an open trial, else the stored tier. */
export function effectiveTierFor(org: OrgTierState | null | undefined): SubscriptionTier {
  return isOnTrial(org) ? TRIAL_TIER : limitsTierFor(org?.subscriptionTier);
}
