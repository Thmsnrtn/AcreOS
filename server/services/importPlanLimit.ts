/**
 * Does this import fit the plan? Asked before any row is written, by the
 * upload route and again by the background worker, so a file that would pass
 * the plan's cap is refused whole and never imported in part.
 *
 * The answer is `checkUsageLimit`'s, the check every other writer of these
 * records uses, so an import gets the tier that check resolves.
 */
import { checkUsageLimit, type UsageLimitResult } from "./usageLimits";
import { planLimitDetails, planLimitMessage } from "@shared/billing/plan-limit-copy";

const CAPPED = { leads: "leads", properties: "properties", notes: "notes" } as const;

/** The exceeded limit, or null when `rows` more fit (or the plan does not cap this kind). */
export async function importOverPlanLimit(organizationId: number, kind: string, rows: number): Promise<UsageLimitResult | null> {
  if (!Object.hasOwn(CAPPED, kind)) return null;
  const usage = await checkUsageLimit(organizationId, CAPPED[kind as keyof typeof CAPPED]);
  return usage.limit !== null && usage.current + rows > usage.limit ? usage : null;
}

/** The refusal in the words the route's 429 uses. */
export function importPlanLimitMessage(usage: UsageLimitResult, rows: number): string {
  return `${planLimitMessage(
    planLimitDetails({ resourceType: usage.resourceType, tier: usage.tier, current: usage.current, limit: usage.limit, requested: rows }),
  )} Nothing from this file was imported.`;
}
