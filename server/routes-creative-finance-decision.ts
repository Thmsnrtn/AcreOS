/**
 * Creative-finance decision desk - the creative_finance vertical's
 * kit-recorded decision.
 *
 * POST /api/creative-finance/decide
 *   Records the operator's call (finance / offer / pass) on a property as a
 *   decision under the creative_finance strategy pack, citing a
 *   `creative_finance_terms` scenario recomputed HERE from the terms the
 *   operator is structuring, with the operator's own rationale and an
 *   operator-chosen review date. Through the shared kit
 *   (recordUnderwrittenDecision), so the evidence-rule-v2 ownership guard runs
 *   before anything is written, the scenario is written first and the
 *   decision cites it.
 *
 * WHAT IS RECOMPUTED, NOT ACCEPTED
 *   The engine's figures (monthly spread, balloon amount, total interest,
 *   profit, total cost) are never read from the request. The request carries
 *   the nine terms being structured; the engine refuses a missing, negative or
 *   inconsistent term rather than assuming one.
 *
 * EVERY TERM IS THE OPERATOR'S STATEMENT
 *   The wrap terms are the operator's proposal. The subject-to balance,
 *   payment, rate and term are facts about someone else's loan that Eighty Chains has
 *   not verified against a servicer, so each is recorded on the scenario as
 *   operator-stated (origin "user"), never as a platform fact.
 *
 * WHAT THIS IS NOT
 *   - Not a determination. It does not run the Dodd-Frank screen, the
 *     ability-to-repay gate or any exclusion test, and it says nothing about
 *     whether a structure is permitted. Those stay with their own surfaces and
 *     with counsel.
 *   - Not an origination. It creates no note, activates nothing, signs nothing
 *     and opens no e-sign ceremony.
 *   - Not money movement. Nothing is charged, sent or moved; customer money
 *     never touches an Eighty Chains account.
 *
 * Records a decision; sends nothing, contacts nobody, moves no money.
 */
import { Router, type Response } from "express";
import { z } from "zod";
import type { AuthenticatedRequest } from "./types/request";
import { getOrganizationId, getUserId } from "./types/request";
import { Errors } from "./utils/errors";
import { ScenarioEngineError, type ScenarioAssumption } from "@shared/economics/scenario";
import {
  describeProperty,
  loadOrgProperty,
  recordUnderwrittenDecision,
  underwriteBodySchema,
} from "./services/underwriting/verticalDecision";

const router = Router();

const KINDS = ["finance", "offer", "pass"] as const;

const cents = z.number().int().min(0).max(100_000_000_000);
const pct = z.number().finite().min(0).max(100);
const months = z.number().int().min(1).max(1200);

/**
 * The kit's body, minus its free-form `inputs`: here the engine inputs are
 * built on the server from named, typed terms. `kind`, `choice`, `rationale`
 * and the required-nullable `reviewDueAt` keep the kit's own validation - one
 * regime, not two.
 */
const creativeFinanceDecideBodySchema = underwriteBodySchema(KINDS)
  .omit({ inputs: true })
  .extend({
    terms: z.object({
      wrapPriceCents: cents,
      downPaymentCents: cents,
      wrapRatePct: pct,
      wrapTermMonths: months,
      balloonMonths: months,
      subjectToBalanceCents: cents,
      subjectToPaymentCents: cents,
      subjectToRatePct: pct,
      subjectToTermMonths: months,
    }),
  });

const WRAP_TERMS = [
  ["wrapPriceCents", "cents"],
  ["downPaymentCents", "cents"],
  ["wrapRatePct", "percent"],
  ["wrapTermMonths", "months"],
  ["balloonMonths", "months"],
] as const;
const SUBJECT_TO_TERMS = [
  ["subjectToBalanceCents", "cents"],
  ["subjectToPaymentCents", "cents"],
  ["subjectToRatePct", "percent"],
  ["subjectToTermMonths", "months"],
] as const;

router.post("/decide", async (req: AuthenticatedRequest, res: Response) => {
  try {
    const organizationId = getOrganizationId(req);
    const userId = getUserId(req);
    const parsed = creativeFinanceDecideBodySchema.safeParse(req.body);
    if (!parsed.success) return Errors.validationFailed(res, parsed.error);
    const body = parsed.data;

    const property = await loadOrgProperty(organizationId, body.propertyId);
    if (!property) return Errors.notFound(res, "Property");

    const terms = body.terms;
    const stated: ScenarioAssumption[] = [
      ...WRAP_TERMS.map(
        ([key, unit]): ScenarioAssumption => ({
          key: `term_${key}`,
          value: terms[key],
          unit,
          origin: "user",
          basis: "A term of the wrap the operator is structuring, as the operator stated it.",
        }),
      ),
      ...SUBJECT_TO_TERMS.map(
        ([key, unit]): ScenarioAssumption => ({
          key: `term_${key}`,
          value: terms[key],
          unit,
          origin: "user",
          basis:
            "A fact about the existing (underlying) loan, as the operator stated it. Eighty Chains has not verified it against the servicer or the note.",
        }),
      ),
    ];

    const out = await recordUnderwrittenDecision(organizationId, {
      subjectType: "property",
      subjectId: property.id,
      engineId: "creative_finance_terms",
      strategyPackId: "creative_finance",
      inputs: { ...terms },
      assumptions: stated,
      scenarioLabel: `Creative-finance terms - ${describeProperty(property)}`,
      kind: body.kind,
      choice: body.choice,
      rationale: body.rationale,
      actorRef: userId,
      // The real authority: an authenticated org member deciding by hand on
      // their own org's property (tenancy checked above).
      authority: "org_member:creative_finance_decide",
      reviewDueAt: body.reviewDueAt ? new Date(body.reviewDueAt) : null,
    });

    res.json({ ...out, recordKind: "decision" as const });
  } catch (err) {
    if (err instanceof ScenarioEngineError) return Errors.badRequest(res, err.message);
    Errors.internal(res, err);
  }
});

export default router;
