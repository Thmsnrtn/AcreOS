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
import {
  E2E_PERSONA_USER_ID_PREFIX,
  requestCarriesValidE2eToken,
  resolveTestUserId,
} from "../auth/testAuth";
import { isProductionApp, isStagingApp } from "../utils/deployEnvironment";
import { logger } from "../utils/logger";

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

/*
 * ── The one exception: a fresh dedicated walk org on staging ───────────────
 *
 * Founder decision 2026-12-07 #2 (docs/company/founder-decisions-2026-12-07-bar.md):
 * "a fresh dedicated walk org on staging may adopt a registry_only type. The
 * exception must be impossible in production by construction, falsified by
 * test, and invisible to real signups." The promised bar needs a journey walk
 * on a fresh dedicated org, and a stranger-style onboarding walk, for each of
 * the ten registry verticals; the rule above refuses every new org, so
 * neither could ever run.
 *
 * The exception applies only when EVERY one of these holds:
 *
 *   STAGING — isStagingApp(): FLY_APP_NAME is exactly "acreos-staging". The
 *     production app is "acreos", a different exact string, so production
 *     can never satisfy it; unset or unknown also refuses (fail closed).
 *
 *   WALK ORG — the org came from the existing journey-walk path, the one
 *     tests/journey/drivers/staging.ts drives:
 *       a. this request carries a valid X-E2E-Auth-Token. That secret is set
 *          on acreos-staging only (server/auth/testAuth.ts) — not a new
 *          header or secret, the one the walk already authenticates with;
 *       b. the signed-in user is a persona test identity (clerkUserId starts
 *          `e2e_persona_`) AND is the identity this request's own
 *          `__session=e2e-persona-<slug>` cookie resolves to. Clerk issues
 *          `user_…` ids, so a real signup can never carry one;
 *       c. that user OWNS the org — a dedicated walk org, not a membership;
 *       d. the org has not completed onboarding — a fresh org.
 *
 * Every exercised exception is logged (logger.warn) and written to the
 * hash-chained audit_events log, naming the org, the type and the route.
 * Nothing else changes: existing orgs keep the grandfather clause above,
 * and a real signup on staging is still refused.
 */

/** What the exception reads off the request — the Express request satisfies it. */
export interface AdoptionRequest {
  headers: Record<string, string | string[] | undefined>;
  user?: { id?: string | null; clerkUserId?: string | null } | null;
}

/** What the exception reads off the organization. */
export interface AdoptionOrg {
  id: number;
  ownerId?: string | null;
  onboardingCompleted?: boolean | null;
}

const STAGING_WALK_EXCEPTION_ACTION = "org.registry_only_staging_walk_adoption";

/**
 * True only for a fresh, dedicated journey-walk org on the staging app.
 *
 * Exported for the one other staging-walk hook that needs the same answer —
 * per-org simulationMode for the walk org (server/services/
 * stagingWalkSimulation.ts). One predicate, so the two exceptions can never
 * drift apart: whatever narrows or widens one narrows or widens both.
 */
export function isStagingWalkOrg(req: AdoptionRequest, org: AdoptionOrg): boolean {
  // STAGING — positive identification, and never production.
  if (isProductionApp() || !isStagingApp()) return false;

  // WALK ORG (a): the staging walk token is on this request (read through
  // testAuth's one door — this module never reads the header itself).
  if (!requestCarriesValidE2eToken(req)) return false;

  // (b): a persona test identity, resolved from this request's own cookie.
  const clerkUserId = req.user?.clerkUserId;
  if (!clerkUserId || !clerkUserId.startsWith(E2E_PERSONA_USER_ID_PREFIX)) return false;
  const cookie = req.headers["cookie"];
  if (resolveTestUserId(Array.isArray(cookie) ? cookie.join("; ") : cookie) !== clerkUserId) return false;

  // (c): the persona owns the org.
  const userId = req.user?.id;
  if (!userId || org.ownerId !== userId) return false;

  // (d): the org is fresh.
  if (org.onboardingCompleted === true) return false;

  return true;
}

/**
 * The adoption rule as every route applies it: evaluateBusinessTypeAdoption,
 * plus the staging walk-org exception. A refusal the exception lifts is
 * recorded before it is allowed.
 */
export async function evaluateBusinessTypeAdoptionForRequest(
  req: AdoptionRequest,
  org: AdoptionOrg,
  currentBusinessType: string | null | undefined,
  requestedBusinessType: string | null | undefined,
  route: string,
): Promise<BusinessTypeAdoptionVerdict> {
  const verdict = evaluateBusinessTypeAdoption(currentBusinessType, requestedBusinessType);
  if (verdict.allowed) return verdict;
  if (!isStagingWalkOrg(req, org)) return verdict;

  const trace = {
    organizationId: org.id,
    businessType: requestedBusinessType,
    previousBusinessType: currentBusinessType ?? null,
    route,
    flyApp: process.env.FLY_APP_NAME,
    decision: "founder-decisions-2026-12-07-bar #2",
  };
  logger.warn("[fd1] registry_only adoption allowed for a staging walk org", trace);
  const { auditLog } = await import("../utils/auditLog");
  await auditLog({
    actor: { userId: req.user?.clerkUserId ?? req.user?.id ?? null },
    action: STAGING_WALK_EXCEPTION_ACTION,
    target: { type: "organization", id: org.id },
    justification: "FD1 staging walk-org exception (founder decision 2026-12-07 #2)",
    metadata: trace,
  });
  return { allowed: true };
}
