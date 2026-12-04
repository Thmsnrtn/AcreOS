/**
 * Mobile-home underwriting — the mobile-home vertical's decision route
 * (Step 0 gap sheet mobile_home.md, work item 3, bar (b)).
 *
 * POST /api/mobile-home/underwrite
 *   Recomputes the park acquisition underwrite with the
 *   `mobile_home_acquisition` engine from the operator's OWN RECORDED
 *   numbers only (recorded pads and occupancy, recorded lot rent, the
 *   recorded POH/TOH mix and its recorded home rent, recorded utility
 *   pass-through recovery, operating expenses measured from the expense
 *   records), freezes it as a scenario, and records the operator's call
 *   (acquire / offer / hold / pass) as a decision under the mobile_home
 *   strategy pack, citing that scenario. The decision carries the
 *   operator's own review date, so the outcome loop can later grade the
 *   call against what the park actually did.
 *
 * The subject is the property, as on every desk the shared kit serves:
 * the kit's body schema and tenancy check are property-shaped.
 *
 * The kit enforces the guarantees (verticalDecision.ts). The pack and
 * engine are string literals here because evidence rule v2 reads them,
 * and neither is steerable from the request body.
 *
 * NO COMPS OF ANY KIND. Submarket lot-rent comps are excluded for this
 * vertical, and the engine invents none: no market lot rent, no market
 * occupancy, no market cap rate. Every rent in the scenario is the
 * operator's own recorded rent.
 *
 * NO CHATTEL / TITLE / LIEN ASSERTIONS. The POH/TOH mix is a count of
 * what the operator recorded. The home record in this product is
 * operator-asserted — AcreOS never checks a title against a DMV or
 * registry and never characterises a home as chattel or real property —
 * and this desk treats the operator's designation exactly that way: it
 * is their record, never presented as verified against any registry.
 *
 * Records a decision; buys nothing, sends nothing, moves no money.
 * With expenses unmeasured the engine returns no NOI, which the record
 * states rather than papering over.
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
const bodySchema = underwriteBodySchema(["acquire", "offer", "hold", "pass"] as const);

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
      engineId: "mobile_home_acquisition",
      strategyPackId: "mobile_home",
      inputs: body.inputs,
      scenarioLabel: `Mobile-home underwrite — ${describeProperty(property)}`,
      kind: body.kind,
      choice: body.choice,
      rationale: body.rationale,
      actorRef: userId,
      // The real authority: an authenticated org member, acting by hand on
      // their own org's property (tenancy checked above).
      authority: "org_member:mobile_home_underwrite",
      reviewDueAt: body.reviewDueAt ? new Date(body.reviewDueAt) : null,
    });
    res.json(out);
  } catch (err) {
    if (err instanceof ScenarioEngineError) return Errors.badRequest(res, err.message);
    Errors.internal(res, err);
  }
});

export default router;
