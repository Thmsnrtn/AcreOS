/**
 * FD1 maturity gate — server-side enforcement (issue #1099; FF-02 / HYB-2 /
 * STR-2 / COM-2).
 *
 * The registry (shared/business-types.ts) marks ten of the fifteen verticals
 * `registry_only`: registered, and their existing books keep every surface,
 * but NOT offered to new signups. Until now that rule lived only in the
 * client (onboarding-v2 filters its choices by `isProductionReady`) —
 * `isProductionReady` had zero server callers, so every server write path
 * that sets an organization's business type accepted all fifteen types for
 * any org, and any org could convert itself into a registry_only vertical
 * through the API.
 *
 * THE RULE (one guard, applied at every server writer of the org's type):
 * the three routes that name a type outright — POST
 * /api/onboarding/provision, POST /api/onboarding/complete, PUT
 * /api/me/persona — and the four merge/replace paths a type can ride in on
 * (PR #1121 audit D1): PUT /api/onboarding/step, POST
 * /api/onboarding/complete-step, PATCH /api/onboarding/progress, and PATCH
 * /api/organization (whose free-record onboardingData replaces the stored
 * blob). The merge paths matter because the bypass composed: set the type
 * through a step payload, then /complete naming no type would seed sample
 * data for the stored registry_only type.
 *   An adoption is refused when ALL of these hold —
 *     1. the request names a business type, and
 *     2. that type is a known registry id, and
 *     3. the type is not production-ready (maturity is neither core nor
 *        beta — today: registry_only; roadmap would refuse identically),
 *        and
 *     4. the organization's CURRENT stored type
 *        (organizations.onboardingData.businessType) is not already that
 *        exact type.
 *   Everything else is allowed: core/beta adoptions, requests that name no
 *   type, unknown ids (each route's own validation owns those — the guard
 *   never re-labels an unknown id as a maturity refusal), and — the
 *   grandfather clause — an org re-confirming the registry_only type it
 *   already carries. Existing books (founder orgs, staging walk fixtures,
 *   grandfathered tenants) keep operating untouched: the guard only ever
 *   runs at the moment a route would WRITE a type, and it blocks the write
 *   into a registry_only type, never reads, never any other write.
 */

import { getBusinessType, isProductionReady } from "@shared/business-types";

export type BusinessTypeAdoptionVerdict =
  | { allowed: true }
  | { allowed: false; message: string };

export function evaluateBusinessTypeAdoption(
  currentBusinessType: string | null | undefined,
  requestedBusinessType: string | null | undefined,
): BusinessTypeAdoptionVerdict {
  if (!requestedBusinessType) return { allowed: true };
  const meta = getBusinessType(requestedBusinessType);
  if (!meta) return { allowed: true };
  if (isProductionReady(requestedBusinessType)) return { allowed: true };
  if (currentBusinessType === requestedBusinessType) return { allowed: true };
  return {
    allowed: false,
    message:
      `"${meta.label}" (${meta.id}) is a registry-only vertical — it is not open to new signups. ` +
      `Organizations already on it keep every surface, but a new organization must choose one of the launched verticals.`,
  };
}
