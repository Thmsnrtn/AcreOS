/**
 * Solene (Phase B L2.6) — plan-then-execute founder routes.
 *
 *   GET  /api/founder/plan-proposals          — list, ?status= ?limit=
 *   GET  /api/founder/plan-proposals/:id      — single proposal
 *   POST /api/founder/plan-proposals/:id/approve
 *     body: { decisionRationale?, enqueueOptions? }
 *   POST /api/founder/plan-proposals/:id/reject
 *     body: { decisionRationale }
 *
 * Auth: isAuthenticated + requireFounder. Mounted by registerRoutes in
 * server/routes.ts.
 *
 * Every catch answers by class: a PlanProposalRefusal is a 404 or a 409 with
 * fixed copy, anything else a 500 through Errors.internal. No thrown text is
 * returned to the caller.
 */

import type { Express, Response } from "express";
import { isAuthenticated, requireFounder } from "./auth";
import type { AuthenticatedRequest } from "./types/request";
import { Errors } from "./utils/errors";
import {
  approvePlan,
  getProposal,
  listPendingPlans,
  rejectPlan,
  PlanProposalRefusal,
  type ApprovePlanEnqueueOptions,
} from "@acreos/solene";
import {
  PLAN_PROPOSAL_STATUSES,
  type PlanProposalStatus,
} from "@shared/schema/solene-plan-proposals";
import {
  DISPATCH_AGENT_ROLES,
  DISPATCH_SOURCE_TYPES,
  type SoleneDispatchAgentRole,
  type SoleneDispatchSourceType,
} from "@shared/schema/solene-dispatch";
import { db } from "./db";
import { planProposals } from "@shared/schema/solene-plan-proposals";
import { and, desc, eq } from "drizzle-orm";
import { logger } from "./utils/logger";
import { routeParam } from "./utils/routeParams";

function clampLimit(raw: unknown): number {
  const n = Number(raw);
  if (!Number.isFinite(n)) return 50;
  return Math.min(Math.max(1, Math.floor(n)), 200);
}

function parseStatus(raw: unknown): PlanProposalStatus | undefined {
  if (typeof raw !== "string" || raw.length === 0) return undefined;
  return PLAN_PROPOSAL_STATUSES.includes(raw as PlanProposalStatus)
    ? (raw as PlanProposalStatus)
    : undefined;
}

function parseAgentRole(raw: unknown): SoleneDispatchAgentRole | undefined {
  if (typeof raw !== "string" || raw.length === 0) return undefined;
  return DISPATCH_AGENT_ROLES.includes(raw as SoleneDispatchAgentRole)
    ? (raw as SoleneDispatchAgentRole)
    : undefined;
}

/**
 * The enqueue options, or the name of the first field that is wrong. It
 * returns rather than throws, so the 400 carries fixed copy naming the field,
 * not an echo of a thrown message (which carried the caller's own value).
 */
type ParsedEnqueueOptions =
  | { ok: true; value: ApprovePlanEnqueueOptions | undefined }
  | { ok: false; field: "sourceType" | "sourceId" | "promptText" };

function parseEnqueueOptions(raw: unknown): ParsedEnqueueOptions {
  if (!raw || typeof raw !== "object") return { ok: true, value: undefined };
  const o = raw as Record<string, unknown>;
  const sourceType = o.sourceType;
  const sourceId = o.sourceId;
  const promptText = o.promptText;
  if (
    typeof sourceType !== "string" ||
    !DISPATCH_SOURCE_TYPES.includes(sourceType as SoleneDispatchSourceType)
  ) {
    return { ok: false, field: "sourceType" };
  }
  if (typeof sourceId !== "string" || sourceId.trim().length === 0) {
    return { ok: false, field: "sourceId" };
  }
  if (typeof promptText !== "string" || promptText.trim().length === 0) {
    return { ok: false, field: "promptText" };
  }
  const out: ApprovePlanEnqueueOptions = {
    sourceType: sourceType as SoleneDispatchSourceType,
    sourceId,
    promptText,
  };
  if (typeof o.maxCostUsd === "number") out.maxCostUsd = o.maxCostUsd;
  if (typeof o.timeoutMs === "number") out.timeoutMs = o.timeoutMs;
  if (typeof o.priority === "number") out.priority = o.priority;
  return { ok: true, value: out };
}

/**
 * The decision refusals, answered by class: a missing proposal is a 404, one
 * that is no longer 'proposed' a 409 with fixed copy. Anything else is a
 * fault. These used to be classified by searching the thrown text for "not
 * found" and "only 'proposed'", so ANY error whose text held "not found" — a
 * driver error included — was reported as a missing proposal.
 */
function answerDecisionFailure(
  res: Response,
  err: unknown,
  verb: "approved" | "rejected",
): void {
  if (err instanceof PlanProposalRefusal) {
    if (err.code === "not_found") {
      Errors.notFound(res, "Plan proposal");
    } else {
      Errors.conflict(res, `Only a proposal in status 'proposed' can be ${verb}.`, {
        code: err.code,
      });
    }
    return;
  }
  Errors.internal(res, err);
}

export function registerPlanProposalRoutes(app: Express): void {
  // --------------------------------------------------------------------------
  // GET /api/founder/plan-proposals — list
  // --------------------------------------------------------------------------
  app.get(
    "/api/founder/plan-proposals",
    isAuthenticated,
    requireFounder,
    async (req: AuthenticatedRequest, res: Response) => {
      try {
        const limit = clampLimit(req.query.limit);
        const status = parseStatus(req.query.status);
        const agentRole = parseAgentRole(req.query.agentRole);

        // 'proposed' has a fast path through the service; for everything else
        // we run a small inline query so we don't add list-by-status to the
        // service surface this wave.
        if (!status || status === "proposed") {
          const rows = await listPendingPlans({ agentRole, limit });
          return res.json({ proposals: rows, total: rows.length });
        }

        const where = agentRole
          ? and(
              eq(planProposals.status, status),
              eq(planProposals.agentRole, agentRole),
            )
          : eq(planProposals.status, status);
        const rows = await db
          .select()
          .from(planProposals)
          .where(where)
          .orderBy(desc(planProposals.proposedAt))
          .limit(limit);
        return res.json({ proposals: rows, total: rows.length });
      } catch (err) {
        logger.error("[plan-proposals] list failed", { err: String(err) });
        return Errors.internal(res, err);
      }
    },
  );

  // --------------------------------------------------------------------------
  // GET /api/founder/plan-proposals/:id — single
  // --------------------------------------------------------------------------
  app.get(
    "/api/founder/plan-proposals/:id",
    isAuthenticated,
    requireFounder,
    async (req: AuthenticatedRequest, res: Response) => {
      try {
        const id = Number(routeParam(req.params.id));
        if (!Number.isFinite(id) || !Number.isInteger(id) || id <= 0) {
          return Errors.badRequest(res, "invalid proposal id");
        }
        const row = await getProposal(id);
        if (!row) return Errors.notFound(res, "Plan proposal");
        return res.json({ proposal: row });
      } catch (err) {
        logger.error("[plan-proposals] get failed", { err: String(err) });
        return Errors.internal(res, err);
      }
    },
  );

  // --------------------------------------------------------------------------
  // POST /api/founder/plan-proposals/:id/approve
  // --------------------------------------------------------------------------
  app.post(
    "/api/founder/plan-proposals/:id/approve",
    isAuthenticated,
    requireFounder,
    async (req: AuthenticatedRequest, res: Response) => {
      try {
        const id = Number(routeParam(req.params.id));
        if (!Number.isFinite(id) || !Number.isInteger(id) || id <= 0) {
          return Errors.badRequest(res, "invalid proposal id");
        }
        const body = (req.body ?? {}) as Record<string, unknown>;
        const decisionRationale =
          typeof body.decisionRationale === "string"
            ? body.decisionRationale
            : undefined;

        const parsed = parseEnqueueOptions(body.enqueueOptions);
        if (!parsed.ok) {
          return Errors.badRequest(res, `invalid enqueueOptions.${parsed.field}`, {
            field: parsed.field,
          });
        }
        const enqueueOptions = parsed.value;

        const result = await approvePlan(id, {
          decidedBy: "tom",
          decisionRationale,
          enqueueOptions,
        });
        return res.json({
          ok: true,
          proposalId: id,
          executedDispatchId: result.executedDispatchId ?? null,
        });
      } catch (err) {
        logger.error("[plan-proposals] approve failed", {
          err: String(err),
          id: routeParam(req.params.id),
        });
        return answerDecisionFailure(res, err, "approved");
      }
    },
  );

  // --------------------------------------------------------------------------
  // POST /api/founder/plan-proposals/:id/reject
  // --------------------------------------------------------------------------
  app.post(
    "/api/founder/plan-proposals/:id/reject",
    isAuthenticated,
    requireFounder,
    async (req: AuthenticatedRequest, res: Response) => {
      try {
        const id = Number(routeParam(req.params.id));
        if (!Number.isFinite(id) || !Number.isInteger(id) || id <= 0) {
          return Errors.badRequest(res, "invalid proposal id");
        }
        const body = (req.body ?? {}) as Record<string, unknown>;
        const decisionRationale = body.decisionRationale;
        if (
          typeof decisionRationale !== "string" ||
          decisionRationale.trim().length === 0
        ) {
          return Errors.badRequest(
            res,
            "decisionRationale required to reject a plan",
          );
        }

        await rejectPlan(id, {
          decidedBy: "tom",
          decisionRationale,
        });
        return res.json({ ok: true, proposalId: id });
      } catch (err) {
        logger.error("[plan-proposals] reject failed", {
          err: String(err),
          id: routeParam(req.params.id),
        });
        return answerDecisionFailure(res, err, "rejected");
      }
    },
  );
}
