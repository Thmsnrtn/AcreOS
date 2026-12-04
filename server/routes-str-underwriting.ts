/**
 * Short-term-rental underwriting — the short-term-rental vertical's
 * decision route (Step 0 gap sheet short_term_rental.md, work item 2,
 * bar (b)).
 *
 * POST /api/short-term-rental/underwrite
 *   Recomputes the acquisition/hold underwrite with the
 *   `str_acquisition` engine (NOI, cash flow, cash-on-cash and DSCR
 *   from the operator's OWN entered ADR, occupancy, guest fees,
 *   cleaning cost, platform fee and fixed expenses), freezes it as a
 *   scenario, and records the operator's call (acquire / hold / pass)
 *   as a decision under the short_term_rental strategy pack, citing
 *   that scenario. The decision carries the operator's own review
 *   date, so the outcome loop can later grade the call against what
 *   the property actually did.
 *
 * The subject is the property, as on every desk the shared kit serves:
 * the kit's body schema and tenancy check are property-shaped.
 *
 * The kit enforces the guarantees (verticalDecision.ts). The pack and
 * engine are string literals here because evidence rule v2 reads them,
 * and neither is steerable from the request body.
 *
 * Records a decision; buys nothing, sends nothing, moves no money.
 * There is no market-ADR or comps source behind this engine — the
 * residential-comps hard-stop stands — and no channel/OTA sync exists:
 * every figure is entered by the operator, and a missing one is
 * refused rather than defaulted.
 */
import { Router, type Response } from "express";
import type { AuthenticatedRequest } from "./types/request";
import { getOrganizationId, getUserId } from "./types/request";
import { Errors } from "./utils/errors";
import { ScenarioEngineError } from "@shared/economics/scenario";
import {
  describeProperty,
  loadOrgProperty,
  recordUnderwrittenDecision,
  underwriteBodySchema,
} from "./services/underwriting/verticalDecision";

const router = Router();
const bodySchema = underwriteBodySchema(["acquire", "hold", "pass"] as const);

router.post("/underwrite", async (req: AuthenticatedRequest, res: Response) => {
  try {
    const organizationId = getOrganizationId(req);
    const userId = getUserId(req);
    const parsed = bodySchema.safeParse(req.body);
    if (!parsed.success) return Errors.validationFailed(res, parsed.error);
    const body = parsed.data;

    const property = await loadOrgProperty(organizationId, body.propertyId);
    if (!property) return Errors.notFound(res, "Property");

    const out = await recordUnderwrittenDecision(organizationId, {
      subjectType: "property",
      subjectId: property.id,
      engineId: "str_acquisition",
      strategyPackId: "short_term_rental",
      inputs: body.inputs,
      scenarioLabel: `Short-term rental underwrite — ${describeProperty(property)}`,
      kind: body.kind,
      choice: body.choice,
      rationale: body.rationale,
      actorRef: userId,
      // The real authority: an authenticated org member, acting by hand on
      // their own org's property (tenancy checked above).
      authority: "org_member:str_underwrite",
      reviewDueAt: body.reviewDueAt ? new Date(body.reviewDueAt) : null,
    });
    res.json(out);
  } catch (err) {
    if (err instanceof ScenarioEngineError) return Errors.badRequest(res, err.message);
    Errors.internal(res, err);
  }
});

export default router;
