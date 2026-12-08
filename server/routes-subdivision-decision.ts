/**
 * Subdivision V1, Leg 4 — the decision desk on a parent parcel the org holds
 * (package 2026-11 §6, §7).
 *
 *   POST /api/subdivision/decide          — record the operator's pursue / pass
 *                                           call through the shared decision kit (§6.1)
 *   GET  /api/subdivision/parcels/:id/desk — the desk's read model: the latest
 *                                           screen run, the recorded decisions,
 *                                           the pricing locks, the critical path
 *
 * §6.1 — THE DECISION. The feasibility inputs arrive from the operator and are
 * recomputed server-side through the kit (`recordUnderwrittenDecision`, engine
 * `subdivision_feasibility`), so the evidence-rule-v2 ownership guard runs
 * before anything is written. The pack follows the org's recorded business
 * type (developer gap sheet, founder call 1: shared desk, per-pack
 * declaration): a developer org records under the "developer" pack, every
 * other org under "subdivider". Each pack is written as a STRING LITERAL at
 * its own call site below — evidence rule v2 credits only literals and voids
 * computed values, so the pack is never computed into a variable. The
 * developer pack is scoped to the entitlement-and-lots workspace: no
 * construction draws, no ground-up/vertical-construction claims. The decision freezes the
 * LATEST buildability screen run as derived assumptions — run id, rule version,
 * trigger counts, and both ends of the yield range with their stated bases — or
 * says, in one assumption, that no screen had been run. Only pursue and pass are
 * accepted: a decision is recorded on the PARENT parcel, never a child lot.
 *
 * §6.2 — PRICING LOCKS are shown with their true grading state, read off each
 * lock's OWN decision record and never rewritten, back-filled or regraded. A
 * lock recorded before 2026-11 (or one saved with no feasibility scenario on
 * file) cites no scenario and carries no review date: it is listed as an
 * "ungraded pricing act". A lock whose record cites the parcel's feasibility
 * scenario is listed as "graded on the parent position" — coarse by
 * construction (sold / abandoned on the whole parcel; lot-level sell-through
 * is not captured by the outcome vocabulary) — with its review date and
 * whether an outcome has been recorded.
 *
 * §6.3 — THE LOOP CLOSES through the existing GET /api/decisions/due, which
 * takes no pack filter: a pursue/pass recorded here with a review date is asked
 * for its outcome like every other decision. This module adds no second queue.
 *
 * Nothing here looks anything up, sends anything, contacts anyone or moves
 * money. The desk reads the org's own rows and the kit records one decision.
 */
import type { Express, Response } from "express";
import { and, desc, eq } from "drizzle-orm";
import { db } from "./db";
import { properties, subdivisionScreenRuns } from "@shared/schema";
import type { AuthenticatedRequest } from "./types/request";
import { getOrganization, getOrganizationId, getUserId } from "./types/request";
import { isAuthenticated } from "./auth";
import { getOrCreateOrg } from "./middleware/getOrCreateOrg";
import { Errors } from "./utils/errors";
import { routeParam } from "./utils/routeParams";
import { clock } from "./utils/clock";
import { ScenarioEngineError, type ScenarioAssumption } from "@shared/economics/scenario";
import type { LotYieldEstimate, RangeEnd } from "@shared/subdivision/lotYield";
import {
  describeProperty,
  loadOrgProperty,
  recordUnderwrittenDecision,
  underwriteBodySchema,
} from "./services/underwriting/verticalDecision";
import { readSubdivisionDesk } from "./services/subdivision/deskRead";

/** Only these two calls are subdivision decisions; defer / offer are not. */
const KINDS = ["pursue", "pass"] as const;

// The kit's own body, WITH its inputs: the feasibility inputs come from the
// operator and are recomputed through the kit (§6.1).
const decideBodySchema = underwriteBodySchema(KINDS);

function parseParcelId(raw: string): number {
  return /^\d+$/.test(raw) ? Number(raw) : NaN;
}

/** The yield range end as a frozen number + its own basis, or nothing when it did not compute. */
function yieldEndAssumption(runId: number, which: "low" | "high", end: RangeEnd | undefined): ScenarioAssumption[] {
  if (!end || end.value === null || end.value === undefined || !Number.isFinite(end.value)) return [];
  return [
    {
      key: `yield_${which}_lots`,
      value: end.value,
      unit: "lots",
      origin: "derived",
      basis: `Frozen from buildability screen run ${runId}'s ${which} yield end. Basis: ${end.basis ?? "not recorded on the run"}`,
    },
  ];
}

export function registerSubdivisionDecisionRoutes(app: Express): void {
  app.post(
    "/api/subdivision/decide",
    isAuthenticated,
    getOrCreateOrg,
    async (req: AuthenticatedRequest, res: Response) => {
      try {
        const organizationId = getOrganizationId(req);
        const userId = getUserId(req);
        const parsed = decideBodySchema.safeParse(req.body);
        if (!parsed.success) return Errors.validationFailed(res, parsed.error.issues);
        const body = parsed.data;

        const property = await loadOrgProperty(organizationId, body.propertyId);
        if (!property) return Errors.notFound(res, "Property");

        // loadOrgProperty does not return parentParcelId — one org-scoped read of our own.
        const [lineage] = await db
          .select({ parentParcelId: properties.parentParcelId })
          .from(properties)
          .where(and(eq(properties.id, property.id), eq(properties.organizationId, organizationId)));
        if (lineage && lineage.parentParcelId !== null && lineage.parentParcelId !== undefined) {
          return Errors.badRequest(
            res,
            "Subdivision decisions are recorded on the parent parcel, not a child lot — record this decision on the parent.",
          );
        }

        const [run] = await db
          .select()
          .from(subdivisionScreenRuns)
          .where(
            and(
              eq(subdivisionScreenRuns.organizationId, organizationId),
              eq(subdivisionScreenRuns.parentParcelId, property.id),
            ),
          )
          .orderBy(desc(subdivisionScreenRuns.createdAt), desc(subdivisionScreenRuns.id))
          .limit(1);

        const evidence: ScenarioAssumption[] = [];
        if (run) {
          const est = run.yieldEstimate as unknown as LotYieldEstimate | null;
          evidence.push(
            { key: "screen_run_id", value: run.id, origin: "derived", basis: "The newest buildability screen run on this parcel when the decision was recorded; run records are append-only." },
            { key: "screen_rule_version", value: run.ruleVersion, origin: "derived", basis: `The screen rule version run ${run.id} was computed under.` },
            { key: "screen_triggered_count", value: run.triggeredCount, origin: "derived", basis: `Triggers that fired on screen run ${run.id}.` },
            { key: "screen_not_determinable_count", value: run.notDeterminableCount, origin: "derived", basis: `Triggers screen run ${run.id} could not determine from the recorded facts.` },
            ...yieldEndAssumption(run.id, "low", est?.yield?.low),
            ...yieldEndAssumption(run.id, "high", est?.yield?.high),
          );
        } else {
          evidence.push({
            key: "screen_state",
            value: "not screened",
            origin: "derived",
            basis: "No buildability screen had been run on this parcel when the decision was recorded.",
          });
        }

        // Two literal call sites, one per pack (see header): the branch picks
        // WHICH literal runs from the org's recorded business type; the pack
        // value itself is never computed. The authority string is per pack so
        // the recorded act names the desk the operator was working as.
        const orgBusinessType = getOrganization(req).onboardingData?.businessType ?? null;
        const out =
          orgBusinessType === "developer"
            ? await recordUnderwrittenDecision(organizationId, {
                subjectType: "property",
                subjectId: property.id,
                engineId: "subdivision_feasibility",
                strategyPackId: "developer",
                inputs: body.inputs,
                assumptions: evidence,
                scenarioLabel: `Subdivision decision — ${describeProperty(property)}`,
                kind: body.kind,
                choice: body.choice,
                rationale: body.rationale,
                actorRef: userId,
                authority: "org_member:subdivision_decide_developer",
                reviewDueAt: body.reviewDueAt ? new Date(body.reviewDueAt) : null,
              })
            : await recordUnderwrittenDecision(organizationId, {
                subjectType: "property",
                subjectId: property.id,
                engineId: "subdivision_feasibility",
                strategyPackId: "subdivider",
                inputs: body.inputs,
                assumptions: evidence,
                scenarioLabel: `Subdivision decision — ${describeProperty(property)}`,
                kind: body.kind,
                choice: body.choice,
                rationale: body.rationale,
                actorRef: userId,
                authority: "org_member:subdivision_decide",
                reviewDueAt: body.reviewDueAt ? new Date(body.reviewDueAt) : null,
              });

        res.json({ ...out, recordKind: "decision" as const });
      } catch (err) {
        if (err instanceof ScenarioEngineError) return Errors.badRequest(res, err.message);
        Errors.internal(res, err);
      }
    },
  );

  app.get(
    "/api/subdivision/parcels/:id/desk",
    isAuthenticated,
    getOrCreateOrg,
    async (req: AuthenticatedRequest, res: Response) => {
      try {
        const organizationId = getOrganizationId(req);
        const parcelId = parseParcelId(routeParam(req.params.id));
        if (!Number.isSafeInteger(parcelId)) return Errors.badRequest(res, "Invalid parcel id");

        const property = await loadOrgProperty(organizationId, parcelId);
        if (!property) return Errors.notFound(res, "Property");

        return res.json(await readSubdivisionDesk(organizationId, property));
      } catch (err) {
        return Errors.internal(res, err);
      }
    },
  );
}
