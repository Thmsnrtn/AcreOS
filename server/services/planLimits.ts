/**
 * Plan limits — ONE definition, because two answers to "is this org near its
 * limit?" is one answer too many.
 *
 * This table lived privately inside `server/jobs/growthAutomation.ts`, where it
 * drives the upsell email. `leadingIndicators.computeLeadingIndicators` — the
 * founder's "orgs approaching plan limits" signal — could not see it, and so
 * INVENTED its numbers instead: it took the first three organizations by
 * `limit(10).slice(0, 3)` and assigned `usagePercent: 75 + i * 8`,
 * `daysToLimit: 14 - i * 3`. Real organization names, beside figures that were
 * a function of array position.
 *
 * Extracted here so both consumers compute the same thing from the same
 * numbers. The numbers are not kept here: this file had its own copy (Starter
 * 500 leads, Pro 5,000) while the caps the product enforces are 250 and 500, so
 * a Starter or Pro account was stopped at its cap long before it could reach
 * "80% of your plan". It also held a deals cap that no plan has. Caps come from
 * shared/billing/tier-limits.ts, and usage from the same counts that refuse the
 * next record (services/usageLimits.ts).
 */
import { TIER_LIMITS, nextPaidTier, type SubscriptionTier } from "@shared/billing/tier-limits";
import { tierDisplayName } from "@shared/billing/plan-limit-copy";
import { getAllUsageLimits } from "./usageLimits";

/** The records a plan caps as a standing count. */
const METERED_RESOURCES = ["leads", "properties", "notes"] as const;
export type MeteredResource = (typeof METERED_RESOURCES)[number];

export interface PlanLimit {
  /** Human-facing tier name. */
  name: string;
  /** The tier an org on this one would move up to. */
  nextTier: SubscriptionTier;
}

/** The tiers that cap records and have a plan above them, from the canonical table. */
export const PLAN_LIMITS: Record<string, PlanLimit> = Object.fromEntries(
  (Object.keys(TIER_LIMITS) as SubscriptionTier[]).flatMap((tier): [string, PlanLimit][] => {
    const nextTier = nextPaidTier(tier);
    const capped = METERED_RESOURCES.some((r) => TIER_LIMITS[tier][r] !== null);
    return capped && nextTier ? [[tier, { name: tierDisplayName(tier), nextTier }]] : [];
  }),
);

/** The tiers that HAVE a limit. Tiers above these are unmetered here. */
export const METERED_TIERS = Object.keys(PLAN_LIMITS);

/** Limits for a tier, or null when the tier is unmetered or unknown. */
export function planLimitsFor(tier: string | null | undefined): PlanLimit | null {
  if (!tier) return null;
  return PLAN_LIMITS[tier] ?? null;
}

export interface PlanUsage {
  resource: MeteredResource;
  current: number;
  limit: number;
  /** current / limit. */
  usage: number;
}

/** The capped record type this org is closest to its cap on; null when none is capped. */
export async function closestPlanLimit(organizationId: number): Promise<PlanUsage | null> {
  const { usage: read } = await getAllUsageLimits(organizationId);
  let closest: PlanUsage | null = null;
  for (const resource of METERED_RESOURCES) {
    const { current, limit } = read[resource];
    if (!limit) continue;
    const usage = current / limit;
    if (!closest || usage > closest.usage) closest = { resource, current, limit, usage };
  }
  return closest;
}

/** What a plan allows, for the upgrade email: "250 leads, 50 properties and 25 notes". */
export function planAllowance(tier: SubscriptionTier): string {
  const parts = METERED_RESOURCES.map((r) => {
    const cap = TIER_LIMITS[tier][r];
    return cap === null ? `unlimited ${r}` : `${cap.toLocaleString("en-US")} ${r}`;
  });
  return `${parts.slice(0, -1).join(", ")} and ${parts[parts.length - 1]}`;
}
