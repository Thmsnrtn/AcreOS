/**
 * Wholesaler state rules — assignment-legality lookup (W-1).
 *
 * GET /api/wholesaler-rules         — directory of all states
 * GET /api/wholesaler-rules/:state  — single-state detail
 *
 * There is no /check route (a request for one would match `/:state`). The
 * compliance pre-check is the exported `checkAssignmentCompliance` below,
 * called in-process by the document generator (routes-doc-system.ts) and the
 * wholesale offer compliance service.
 *
 * Read-only customer endpoints. Updates are paralegal-driven via DB
 * mutation (same pattern as tax_jurisdiction_rules in TD-3).
 */

import type { Express, Response } from "express";
import { BRAND_EMAIL } from "@shared/brand";
import { eq } from "drizzle-orm";
import { db } from "./db";
import { wholesalerStateRules } from "@shared/schema";
import type { AuthenticatedRequest } from "./types/request";
import { isAuthenticated } from "./auth";
import { getOrCreateOrg } from "./middleware/getOrCreateOrg";
import { Errors } from "./utils/errors";
import { logger } from "./utils/logger";
import { routeParam } from "./utils/routeParams";
import {
  isAttorneyReviewed,
  isUnreviewedUnrestricted,
  silentlyPermitsAssignment,
  unreviewedUnrestrictedSummary,
} from "@shared/wholesalerRuleReview";

export function registerWholesalerRuleRoutes(app: Express): void {
  // List all states.
  app.get(
    "/api/wholesaler-rules",
    isAuthenticated,
    getOrCreateOrg,
    async (_req: AuthenticatedRequest, res: Response) => {
      try {
        const rows = await db.select().from(wholesalerStateRules);
        const totalStates = rows.length;
        const reviewedCount = rows.filter((r) => isAttorneyReviewed(r)).length;
        const restrictedCount = rows.filter(
          (r) => r.status !== "unrestricted",
        ).length;
        // G2-2: an `unrestricted` row counsel has not reviewed is served as
        // needing acknowledgement, never as a silent pass.
        const needsAcknowledgementCount = rows.filter((r) => isUnreviewedUnrestricted(r)).length;
        return res.json({
          rules: rows
            .sort((a, b) => a.state.localeCompare(b.state))
            .map((r) => ({ ...r, silentlyPermitted: silentlyPermitsAssignment(r) })),
          totalStates,
          reviewedCount,
          restrictedCount,
          needsAcknowledgementCount,
        });
      } catch (err) {
        logger.error("wholesalerRules.list failed", err instanceof Error ? err : undefined);
        return Errors.internal(res, err);
      }
    },
  );

  // Single state.
  app.get(
    "/api/wholesaler-rules/:state",
    isAuthenticated,
    getOrCreateOrg,
    async (req: AuthenticatedRequest, res: Response) => {
      try {
        const state = routeParam(req.params.state).toUpperCase();
        const [row] = await db
          .select()
          .from(wholesalerStateRules)
          .where(eq(wholesalerStateRules.state, state))
          .limit(1);
        if (!row) {
          // Carla Mendoza fix (2026-05-27): for the 37 unseeded states the
          // prior default was "unrestricted + consult_counsel" — that is a
          // *permissive* fallback, which in a UPL-sensitive product is
          // exactly the wrong direction. A wholesaler in OK / IL / SC who
          // sees "unrestricted" on the dashboard and proceeds is sitting
          // on a license-revocation, refund, and (in OK) a
          // class-A-misdemeanor charge. Flipped to an EXPLICIT-BLOCK
          // default: status=pending_legislation (so the UI treats it
          // identically to a restricted state for the compliance gate),
          // licenseRequired=true (so the doc-generator refuses to emit an
          // assignment template), recommendation=double_close_only, and a
          // summary that names the gap and the user-action to request a
          // citation review. The "preliminary" flag stays true so the
          // sticky banner can render.
          return res.json({
            rule: {
              state,
              status: "pending_legislation",
              licenseRequired: true,
              advertisingRestricted: true,
              recommendation: "double_close_only",
              citation: null,
              summary:
                `No rule entry on file for ${state}. RangeMeridian BLOCKS assignment-template generation for unseeded states until counsel has reviewed the state's broker-licensing + assignment-disclosure regime. Use the double-close path or request a statute review from support.`,
              detail:
                "Unseeded states are treated as license-required by default. " +
                "Reason: in the post–Dodd-Frank wave, the states that most " +
                "aggressively prosecute UPL by wholesalers (OK 59 O.S. § " +
                "858-301; IL 225 ILCS 454/1-10; SC § 40-57-30; PA § 35.201) " +
                "are exactly the states most likely to be missing from a " +
                "partial seed. A permissive default biases failure toward " +
                `the customer. Request review at ${BRAND_EMAIL.support} with ` +
                "the statute citation you want us to load.",
              attorneyReviewedAt: null,
              attorneyReviewedBy: null,
              updatedAt: null,
            },
            preliminary: true,
            unseeded: true,
            requestCitationUrl:
              `mailto:${BRAND_EMAIL.support}?subject=Statute%20citation%20request%3A%20${state}%20wholesaler%20rules&body=I%27m%20wholesaling%20in%20${state}.%20Please%20review%20the%20broker-license%20%2B%20assignment-disclosure%20regime%20and%20seed%20the%20wholesaler_state_rules%20entry.%0A%0AStatute%20citation%20(if%20I%20have%20one)%3A%20`,
          });
        }
        return res.json({
          rule: { ...row, silentlyPermitted: silentlyPermitsAssignment(row) },
          preliminary: !isAttorneyReviewed(row),
        });
      } catch (err) {
        logger.error("wholesalerRules.get failed", err instanceof Error ? err : undefined);
        return Errors.internal(res, err);
      }
    },
  );
}

/**
 * Reusable compliance check called from doc-generation flows.
 * Returns null when generation is OK, or an object with a blocking
 * reason / warning + recommendation to surface to the user.
 */
export interface AssignmentComplianceResult {
  blocked: boolean;       // when true, generation should be refused
  warn: boolean;          // when true (and blocked=false), generation
                          //   proceeds but UI shows a banner
  recommendation: string;
  citation: string | null;
  summary: string;
  attorneyReviewed: boolean;
}

export async function checkAssignmentCompliance(
  state: string | undefined | null,
): Promise<AssignmentComplianceResult> {
  // No state = can't check; lean toward warn (don't silently proceed).
  if (!state) {
    return {
      blocked: false,
      warn: true,
      recommendation: "consult_counsel",
      citation: null,
      summary: "No state specified — cannot check assignment legality.",
      attorneyReviewed: false,
    };
  }

  const stateUp = state.toUpperCase();
  const [rule] = await db
    .select()
    .from(wholesalerStateRules)
    .where(eq(wholesalerStateRules.state, stateUp))
    .limit(1);

  if (!rule) {
    // Carla Mendoza fix (2026-05-27): the previous default was "warn but
    // allow." That silently shipped assignment templates in the 37
    // unseeded states, including OK / IL / SC / PA where assigning a
    // contract for a fee without a broker license is a prosecutable
    // offense. We now BLOCK unseeded states by default and force the
    // operator through the double-close path or a counsel review. This
    // matches the policy on the customer-facing state-detail endpoint
    // above. To unblock a state, seed wholesaler_state_rules with an
    // explicit row (paralegal-reviewed at minimum).
    return {
      blocked: true,
      warn: false,
      recommendation: "double_close_only",
      citation: null,
      summary: `No rule entry on file for ${stateUp}. RangeMeridian blocks assignment-template generation in unseeded states; use the double-close flow or request a statute review.`,
      attorneyReviewed: false,
    };
  }

  // license_required → block. Trey's exact framing: "If RangeMeridian lets me
  // generate and send an assignment-of-contract document in a regulated
  // state without a warning, the platform is materially complicit."
  // We go further than warning when the state is license_required —
  // we block, with a recommendation to use double-close instead.
  if (rule.status === "license_required") {
    return {
      blocked: true,
      warn: false,
      recommendation: rule.recommendation,
      citation: rule.citation,
      summary: rule.summary ?? "Assignment for fee is restricted in this state.",
      attorneyReviewed: isAttorneyReviewed(rule),
    };
  }

  // advertising_restricted or pending_legislation → warn but allow.
  if (rule.status !== "unrestricted") {
    return {
      blocked: false,
      warn: true,
      recommendation: rule.recommendation,
      citation: rule.citation,
      summary: rule.summary ?? "Restrictions apply in this state.",
      attorneyReviewed: isAttorneyReviewed(rule),
    };
  }

  // Founder ruling 2026-12-17C G2-2: `unrestricted` is a reading of state
  // law. Until counsel has reviewed THIS row it is preliminary, so it warns
  // and needs the operator's recorded acknowledgement — every offer and
  // document gate calls this function, so none of them passes it silently.
  if (!silentlyPermitsAssignment(rule)) {
    return {
      blocked: false,
      warn: true,
      recommendation: "consult_counsel",
      citation: rule.citation,
      summary: unreviewedUnrestrictedSummary(stateUp, rule.summary),
      attorneyReviewed: false,
    };
  }

  return {
    blocked: false,
    warn: false,
    recommendation: rule.recommendation,
    citation: rule.citation,
    summary: rule.summary ?? "Permitted in this state.",
    attorneyReviewed: true,
  };
}
