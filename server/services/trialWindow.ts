/**
 * Whether an org is inside its 14-day trial window: THE one test.
 *
 * In-app trial orgs are stored as subscription_status = 'active' on the free
 * tier with trial_ends_at set (middleware/getOrCreateOrg.ts), so testing for
 * status 'trialing' never finds them. The window itself is the test.
 *
 * Kept free of other imports so effectiveTier, credits, paxTurnFunding,
 * trialService and expensiveEndpointGuard can all read it. credits.ts
 * re-exports it for its existing callers.
 */
import { clock } from "../utils/clock";

export function isInTrialWindow(trialEndsAt: Date | string | null | undefined): boolean {
  return !!trialEndsAt && new Date(trialEndsAt) > clock.now();
}
