/**
 * Whether an org's plan may use bring-your-own provider keys — the CLIENT side
 * of the rule `server/routes-byok.ts` enforces (same function:
 * shared/billing/byok-tiers.ts). A page that would otherwise fire
 * GET /api/byok for a free org gets a 403; ask this first and render the
 * plan-honest state instead of requesting what the plan cannot have.
 *
 * `subscriptionTier` undefined means the organization has not loaded yet: the
 * answer is false, so nothing is requested until the plan is known.
 */
import { tierForSubscriptionTier } from "@shared/billing/tier-pricing";
import { byokTierAllows } from "@shared/billing/byok-tiers";

/** May this plan list/connect keys at all (any paid tier — the GET gate)? */
export function planMayListByok(subscriptionTier: string | null | undefined): boolean {
  return byokTierAllows(tierForSubscriptionTier(subscriptionTier));
}

/** May this plan connect the non-AI provider lanes (Twilio, SendGrid, Lob, data)? Pro and above. */
export function planMayConnectProviders(subscriptionTier: string | null | undefined): boolean {
  return byokTierAllows(tierForSubscriptionTier(subscriptionTier), "twilio");
}
