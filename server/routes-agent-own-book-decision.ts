/**
 * Agent-investor own-book decision desk — the agent_investor vertical's
 * gradeable decision route.
 *
 * POST /api/agent-investor/own-book/decide
 *   Recomputes the own-book valuation with the `agent_own_book_valuation`
 *   engine from the operator's provided inputs (their selected comparable
 *   sale prices and/or an AVM value they provide, the asking price, their own
 *   target margin, rehab and closing figures), freezes it as a scenario, and
 *   records the operator's call (acquire / offer / pass) as a decision under
 *   the agent_investor strategy pack, citing that scenario, with the
 *   operator's own review date — so the outcome loop can later grade the call
 *   against what the purchase actually returned (the engine predicts
 *   `profit`).
 *
 * The kit enforces the guarantees (verticalDecision.ts): the arithmetic is
 * recomputed here, the decision cites the scenario, and the ownership guard
 * refuses an engine that does not declare the pack. The pack and engine are
 * string literals here because evidence rule v2 reads them; neither is
 * steerable from the request body.
 *
 * OWN BOOK ONLY. The engine decides the agent's OWN purchase; a client-book
 * deal is not the agent's decision to grade. When the request names a deal,
 * that deal must belong to this org, sit on this property, and be tagged
 * `own_investment` — a client-book (or untagged) deal is refused in plain
 * words rather than graded as if it were the agent's own.
 *
 * NO FEED. The engine never fetches comps or a valuation: whatever the
 * operator selected or provided is what is frozen, with its origin. This
 * route adds no MLS / RESO / IDX path and calls no data provider.
 *
 * RECORD-ONLY. Commission and dual-agency stay record-only elsewhere; nothing
 * here computes a split, pays anyone, generates a disclosure or signs
 * anything. Records a decision; sends nothing, contacts nobody, moves no
 * money.
 */
import { Router, type Response } from "express";
import { z } from "zod";
import { and, eq } from "drizzle-orm";
import { db } from "./db";
import { deals } from "@shared/schema";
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

const bodySchema = underwriteBodySchema(["acquire", "offer", "pass"] as const).extend({
  /** Optional: the own-book deal this decision is about. */
  dealId: z.number().int().positive().optional(),
});

router.post("/own-book/decide", async (req: AuthenticatedRequest, res: Response) => {
  try {
    const organizationId = getOrganizationId(req);
    const userId = getUserId(req);
    const parsed = bodySchema.safeParse(req.body);
    if (!parsed.success) return Errors.validationFailed(res, parsed.error);
    const { dealId, ...body } = parsed.data;

    const property = await loadOrgProperty(organizationId, body.propertyId);
    if (!property) return Errors.notFound(res, "Property");

    if (dealId !== undefined) {
      const [deal] = await db
        .select({ id: deals.id, propertyId: deals.propertyId, dealBook: deals.dealBook })
        .from(deals)
        .where(and(eq(deals.id, dealId), eq(deals.organizationId, organizationId)));
      if (!deal || deal.propertyId !== property.id) return Errors.notFound(res, "Deal");
      if (deal.dealBook !== "own_investment") {
        return Errors.badRequest(
          res,
          "This deal is not tagged as your own book. This desk grades only your own purchases — tag the deal 'own_investment' first, or leave the deal out.",
        );
      }
    }

    const out = await recordUnderwrittenDecision(organizationId, {
      subjectType: "property",
      subjectId: property.id,
      engineId: "agent_own_book_valuation",
      strategyPackId: "agent_investor",
      inputs: body.inputs,
      scenarioLabel: `Own-book decision — ${describeProperty(property)}`,
      kind: body.kind,
      choice: body.choice,
      rationale: body.rationale,
      actorRef: userId,
      // The real authority: an authenticated org member, deciding by hand on
      // their own org's property (tenancy checked above).
      authority: "org_member:agent_own_book_decide",
      reviewDueAt: body.reviewDueAt ? new Date(body.reviewDueAt) : null,
    });
    res.json({ ...out, recordKind: "decision" as const });
  } catch (err) {
    if (err instanceof ScenarioEngineError) return Errors.badRequest(res, err.message);
    Errors.internal(res, err);
  }
});

export default router;
