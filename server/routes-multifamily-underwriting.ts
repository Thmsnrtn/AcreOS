/**
 * Multifamily underwriting — the multifamily vertical's decision route
 * (Step 0 gap sheet multifamily.md, work items 2+3, bar (b)).
 *
 * POST /api/multifamily/underwrite
 *   Recomputes the building's NOI underwrite with the `multifamily_noi`
 *   engine (measured operating expense, NOI, cap rate, expense ratio,
 *   GRM — NOI-based underwriting ONLY; this desk makes no DSCR claim),
 *   freezes it as a scenario, and records the operator's call
 *   (acquire / offer / pass / hold) as a decision under the multifamily
 *   strategy pack, citing that scenario. The decision carries the
 *   operator's own review date, so the outcome loop can later grade the
 *   call against what the building actually cost and did.
 *
 * POST /api/multifamily/preview
 *   The desk-scoped preview: same derivation, same engine, nothing
 *   persisted — what the workbench shows while the operator types (the
 *   shared /api/scenarios/preview cannot derive measured op-ex, which is
 *   why this desk previews through its own route).
 *
 * MEASURED OP-EX IS DERIVED HERE, NEVER ACCEPTED. The engine's measured
 * inputs (`measuredOpExRowCount`, `measuredOpExMonthsCovered`,
 * `measuredOpExMonthlyCents`) are computed server-side from this org's
 * `property_expenses` ledger via the same `summarizeMeasuredOpEx` the
 * T-12 / investor-analytics path uses. Any copies a caller puts in the
 * request body are discarded before the derived values are set: a
 * caller-supplied count is a claim, a row count from the ledger is a
 * fact (multifamilyNoi.ts's provenance rule).
 *
 * The kit enforces the guarantees (verticalDecision.ts). The pack and
 * engine are string literals here because evidence rule v2 reads them,
 * and neither is steerable from the request body.
 *
 * Records a decision; buys nothing, sends nothing, moves no money.
 */
import { Router, type Response } from "express";
import { and, eq, gte } from "drizzle-orm";
import { z } from "zod";
import type { AuthenticatedRequest } from "./types/request";
import { getOrganizationId, getUserId } from "./types/request";
import { Errors } from "./utils/errors";
import { ScenarioEngineError } from "@shared/economics/scenario";
import { db } from "./db";
import { propertyExpenses } from "@shared/schema";
import { summarizeMeasuredOpEx } from "@shared/rental/noi";
import { clock } from "./utils/clock";
import {
  describeProperty,
  loadOrgProperty,
  previewUnderwriting,
  recordUnderwrittenDecision,
  underwriteBodySchema,
  underwritingInputsSchema,
} from "./services/underwriting/verticalDecision";

const router = Router();
const bodySchema = underwriteBodySchema(["acquire", "offer", "pass", "hold"] as const);

/**
 * The operator's inputs with the measured operating expense DERIVED from
 * this org's property_expenses ledger — the ONE derivation both the
 * decision route and the desk preview run, so the numbers the operator
 * sees while typing are computed from exactly the inputs the recorded
 * scenario freezes. Caller-supplied measured copies are discarded first:
 * they are a claim, and the ledger's are facts.
 */
async function withMeasuredOpEx(
  organizationId: number,
  propertyId: number,
  rawInputs: Record<string, number | string>,
): Promise<Record<string, number | string>> {
  // ── Measured operating expense — property_expenses is the SOLE source ──
  // The trailing-12 window, declared the same way the analytics path
  // declares it: every expense row in the window, handed to the ONE
  // predicate that keeps only OPERATING rows and totals them.
  const twelveAgo = clock.now();
  twelveAgo.setMonth(twelveAgo.getMonth() - 12);
  const twelveAgoDate = twelveAgo.toISOString().slice(0, 10);
  const expenseRows = await db
    .select({
      category: propertyExpenses.category,
      amountCents: propertyExpenses.amountCents,
      isOperating: propertyExpenses.isOperating,
      incurredOn: propertyExpenses.incurredOn,
    })
    .from(propertyExpenses)
    .where(
      and(
        eq(propertyExpenses.organizationId, organizationId),
        eq(propertyExpenses.propertyId, propertyId),
        gte(propertyExpenses.incurredOn, twelveAgoDate),
      ),
    );
  const measured = summarizeMeasuredOpEx(expenseRows);

  // Discard any caller-supplied measured inputs first — they are a
  // claim, and the ledger's are the ones the scenario freezes.
  const {
    measuredOpExRowCount: _claimedRowCount,
    measuredOpExMonthsCovered: _claimedMonths,
    measuredOpExMonthlyCents: _claimedMonthly,
    ...operatorInputs
  } = rawInputs;
  return {
    ...operatorInputs,
    measuredOpExRowCount: measured.rowCount,
    measuredOpExMonthsCovered: measured.monthsCovered,
    // Present only when something was measured: with no operating rows
    // the engine declines from the row count, and a fabricated monthly
    // figure must not ride along in the frozen inputs.
    ...(measured.rowCount > 0
      ? { measuredOpExMonthlyCents: Math.round(measured.sumCents / 12) }
      : {}),
  };
}

router.post("/underwrite", async (req: AuthenticatedRequest, res: Response) => {
  try {
    const organizationId = getOrganizationId(req);
    const userId = getUserId(req);
    const parsed = bodySchema.safeParse(req.body);
    if (!parsed.success) return Errors.validationFailed(res, parsed.error);
    const body = parsed.data;

    const property = await loadOrgProperty(organizationId, body.propertyId);
    if (!property) return Errors.notFound(res, "Property");

    const inputs = await withMeasuredOpEx(organizationId, property.id, body.inputs);

    const out = await recordUnderwrittenDecision(organizationId, {
      subjectType: "property",
      subjectId: property.id,
      engineId: "multifamily_noi",
      strategyPackId: "multifamily",
      inputs,
      scenarioLabel: `Multifamily underwriting — ${describeProperty(property)}`,
      kind: body.kind,
      choice: body.choice,
      rationale: body.rationale,
      actorRef: userId,
      // The real authority: an authenticated org member, acting by hand on
      // their own org's property (tenancy checked above).
      authority: "org_member:multifamily_underwrite",
      reviewDueAt: body.reviewDueAt ? new Date(body.reviewDueAt) : null,
    });
    res.json(out);
  } catch (err) {
    if (err instanceof ScenarioEngineError) return Errors.badRequest(res, err.message);
    Errors.internal(res, err);
  }
});

const previewSchema = z.object({
  propertyId: z.number().int().positive(),
  inputs: underwritingInputsSchema,
});

/**
 * POST /api/multifamily/preview — the desk-scoped preview (the preview
 * seam the shared workbench's previewEndpoint option exists for).
 *
 * The shared preview (POST /api/scenarios/preview) can only run what the
 * client sends, and this desk's whole point is an input the client may
 * NOT send: the measured operating expense. So the desk previews through
 * its own route, which derives measured op-ex from the chosen property's
 * ledger via the same `withMeasuredOpEx` the decision route uses, then
 * runs the same registered engine via the kit's previewUnderwriting.
 * What the operator sees is therefore computed from exactly the inputs a
 * recorded decision would freeze. Persists nothing, decides nothing.
 */
router.post("/preview", async (req: AuthenticatedRequest, res: Response) => {
  try {
    const organizationId = getOrganizationId(req);
    const parsed = previewSchema.safeParse(req.body);
    if (!parsed.success) return Errors.validationFailed(res, parsed.error);

    const property = await loadOrgProperty(organizationId, parsed.data.propertyId);
    if (!property) return Errors.notFound(res, "Property");

    const inputs = await withMeasuredOpEx(organizationId, property.id, parsed.data.inputs);
    res.json(previewUnderwriting("multifamily_noi", inputs));
  } catch (err) {
    if (err instanceof ScenarioEngineError) return Errors.badRequest(res, err.message);
    Errors.internal(res, err);
  }
});

export default router;
