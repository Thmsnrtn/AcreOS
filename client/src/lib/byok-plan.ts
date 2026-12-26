/**
 * Whether an org's plan may use bring-your-own provider keys — the CLIENT side
 * of the rule `server/routes-byok.ts` enforces (same function:
 * shared/billing/byok-tiers.ts). Ask this first and render the plan-honest
 * state instead of offering what the plan cannot connect.
 *
 * `subscriptionTier` undefined means the organization has not loaded yet: the
 * answer is false, so nothing is requested until the plan is known.
 */
import { tierForSubscriptionTier } from "@shared/billing/tier-pricing";
import { byokTierAllows } from "@shared/billing/byok-tiers";

/**
 * The tier whose features apply to the org now. The server computes it
 * (`effectiveTier`: Pro during an open trial, server/services/effectiveTier.ts);
 * `subscriptionTier` is the plan the org is on, and the answer until a cached
 * organization from before that field existed is refetched. Pass this, not
 * `subscriptionTier`, to the two questions below.
 */
export function tierInEffect(
  organization: { effectiveTier?: string | null; subscriptionTier?: string | null } | null | undefined,
): string | null | undefined {
  return organization?.effectiveTier ?? organization?.subscriptionTier;
}

/** May this plan list/connect keys at all (any paid tier)? */
export function planMayListByok(subscriptionTier: string | null | undefined): boolean {
  return byokTierAllows(tierForSubscriptionTier(subscriptionTier));
}

/** May this plan connect the non-AI provider lanes (Twilio, SendGrid, Lob, data)? Pro and above. */
export function planMayConnectProviders(subscriptionTier: string | null | undefined): boolean {
  return byokTierAllows(tierForSubscriptionTier(subscriptionTier), "twilio");
}
