/**
 * Solene (L6.32) — founder-collaboration endpoints.
 *
 * Tom-facing surface for answering / managing the asks dispatched agents
 * have raised. Read endpoints surface the inbox; write endpoints record
 * Tom's answer or supersede an ask whose situation has changed.
 *
 *   GET  /api/founder/asks
 *       ?status=open|answered|timed_out|superseded   (default: open)
 *       ?limit=20                                    (capped at 100)
 *
 *   GET  /api/founder/asks/:id
 *       Single ask + (when present) the recorded answer.
 *
 *   POST /api/founder/asks/:id/answer
 *       body: { answerText?, chosenOptionId? }
 *       Delegates to answerFounderAsk — all format validation lives there.
 *
 *   POST /api/founder/asks/:id/supersede
 *       body: { reason }
 *
 * Auth: isAuthenticated + requireFounder on every endpoint.
 *
 * Registered in server/routes.ts (registerFounderCollabRoutes).
 *
 * An answer or supersede failure is answered by class (answerAskFailure):
 * a FounderAskRefusal keeps its status (404 / 409 / 400) in fixed copy with
 * `details.code`; anything else is a 500.
 */

import { getUserId } from "./types/request";
import type { Express, Response } from "express";
import { isAuthenticated, requireFounder } from "./auth";
import type { AuthenticatedRequest } from "./types/request";
import { Errors, sendError } from "./utils/errors";
import { logger } from "./utils/logger";
import {
  answerFounderAsk,
  getAsk,
  listOpenAsks,
  supersedeAsk,
} from "./services/solene/founderCollab";
import {
  APPROVED_ASK_NOT_QUEUED_COPY,
  ApprovedAskNotQueuedError,
  FOUNDER_ASK_REFUSAL_COPY,
  FounderAskRefusal,
  type FounderAskRefusalCode,
} from "./services/solene/founderAskRefusal";
import { db } from "./db";
import { soleneFounderAsks, FOUNDER_ASK_STATUSES, type SoleneFounderAskStatus } from "@shared/schema/solene-founder-collab";
import { desc, eq, sql } from "drizzle-orm";
import { routeParam } from "./utils/routeParams";

const DEFAULT_LIST_LIMIT = 20;

const REFUSAL_STATUS: Record<FounderAskRefusalCode, 400 | 404 | 409> = {
  not_found: 404,
  not_open: 409,
  stale_version: 409,
  version_required: 400,
  invalid_answer: 400,
  reason_required: 400,
  lost_race: 409,
};

/**
 * Answer an answer/supersede failure by its class, in fixed copy. A refusal
 * keeps its designed status; an approval that was recorded but whose move
 * could not be queued says both halves; anything else is a fault and answers
 * as a 500 — never a 400 carrying a driver's words.
 */
function answerAskFailure(res: Response, err: unknown): void {
  if (err instanceof FounderAskRefusal) {
    const status = REFUSAL_STATUS[err.code];
    const copy = FOUNDER_ASK_REFUSAL_COPY[err.code];
    const details = { code: err.code };
    if (status === 404) return Errors.notFound(res, "ask", { details });
    if (status === 409) return Errors.conflict(res, copy, details);
    return Errors.badRequest(res, copy, details);
  }
  if (err instanceof ApprovedAskNotQueuedError) {
    logger.error("[founder-collab] approval recorded but its move was not queued", err);
    return sendError(res, 500, "APPROVED_ACTION_NOT_QUEUED", APPROVED_ASK_NOT_QUEUED_COPY, {
      code: err.code,
      askId: err.askId,
      answerRecorded: true,
    });
  }
  return Errors.internal(res, err);
}
const MAX_LIST_LIMIT = 100;

export function registerFounderCollabRoutes(app: Express): void {
  // ────────────────────────────────────────────────────────────────────────
  // GET /api/founder/asks
  // ────────────────────────────────────────────────────────────────────────
  app.get(
    "/api/founder/asks",
    isAuthenticated,
    requireFounder,
    async (req: AuthenticatedRequest, res: Response) => {
      try {
        const rawStatus = typeof req.query.status === "string"
          ? req.query.status
          : "open";
        if (
          !(FOUNDER_ASK_STATUSES as readonly string[]).includes(rawStatus)
        ) {
          return Errors.badRequest(
            res,
            `Unknown status='${rawStatus}'`,
            { allowed: FOUNDER_ASK_STATUSES },
          );
        }
        const status = rawStatus as SoleneFounderAskStatus;

        const rawLimit = Number(req.query.limit ?? DEFAULT_LIST_LIMIT);
        const limit = Number.isFinite(rawLimit)
          ? Math.min(Math.max(1, Math.floor(rawLimit)), MAX_LIST_LIMIT)
          : DEFAULT_LIST_LIMIT;

        // The default surface — open asks — is sorted by urgency tier via
        // listOpenAsks. Other statuses are sorted newest-first.
        // `count` is the size of this page; `total` is every ask in the
        // status. The mobile badge read `count` with limit=1, so 200 open asks
        // showed as "1" (DEFECT-0129).
        let rows;
        let total: number;
        if (status === "open") {
          const all = await listOpenAsks();
          rows = all.slice(0, limit);
          total = all.length;
        } else {
          rows = await db
            .select()
            .from(soleneFounderAsks)
            .where(eq(soleneFounderAsks.status, status))
            .orderBy(desc(soleneFounderAsks.askedAt))
            .limit(limit);
          const [{ n }] = await db
            .select({ n: sql<number>`count(*)::int` })
            .from(soleneFounderAsks)
            .where(eq(soleneFounderAsks.status, status));
          total = Number(n);
        }

        return res.json({
          asks: rows,
          count: rows.length,
          total,
        });
      } catch (err) {
        logger.error("[founder-collab] list-asks failed", {
          err: String(err),
        });
        return Errors.internal(res, err);
      }
    },
  );

  // ────────────────────────────────────────────────────────────────────────
  // Uncertain refunds — their own endpoint, so an error loading the asks can
  // never hide them (and vice versa). Founder-only; resolving is recorded.
  // ────────────────────────────────────────────────────────────────────────
  app.get(
    "/api/founder/refunds/uncertain",
    isAuthenticated,
    requireFounder,
    async (_req: AuthenticatedRequest, res: Response) => {
      try {
        const { listUncertainRefunds } = await import("./services/autopilot/hands/apply-refund");
        return res.json({ refunds: await listUncertainRefunds() });
      } catch (err) {
        return Errors.internal(res, err);
      }
    },
  );

  app.post(
    "/api/founder/refunds/:id/resolve",
    isAuthenticated,
    requireFounder,
    async (req: AuthenticatedRequest, res: Response) => {
      const id = Number(routeParam(req.params.id));
      if (!Number.isInteger(id) || id <= 0) return Errors.badRequest(res, "Invalid refund id");
      const organizationId = Number(req.body?.organizationId);
      if (!Number.isInteger(organizationId) || organizationId <= 0) return Errors.badRequest(res, "organizationId required");
      const note = typeof req.body?.note === "string" && req.body.note.trim() ? req.body.note.trim() : "checked on Stripe";
      try {
        const { resolveUncertainRefund } = await import("./services/autopilot/hands/apply-refund");
        const ok = await resolveUncertainRefund(organizationId, id, getUserId(req), note);
        if (!ok) return Errors.notFound(res, "Uncertain refund");
        return res.json({ ok: true });
      } catch (err) {
        return Errors.internal(res, err);
      }
    },
  );

  // ────────────────────────────────────────────────────────────────────────
  // Refund-request queue (refund automation, design 2026-11 §3.3) — every
  // request automation did not process, with its brake, verdicts and SLA.
  // Same shape as the uncertain-refunds pair above; the logic lives in
  // services/refunds/refundQueue.ts. Under /api/founder these inherit
  // isAuthenticated + requireClerkMFA (routes.ts) on top of requireFounder.
  // ────────────────────────────────────────────────────────────────────────
  app.get(
    "/api/founder/refund-requests",
    isAuthenticated,
    requireFounder,
    async (_req: AuthenticatedRequest, res: Response) => {
      try {
        const { listFounderRefundQueue } = await import("./services/refunds/refundQueue");
        const requests = await listFounderRefundQueue();
        return res.json({ requests, count: requests.length });
      } catch (err) {
        return Errors.internal(res, err);
      }
    },
  );

  // §5A guarantee tail exposure (P1-14 / B2): what the guarantee currently
  // stands behind, its burn-down, and how much the B7 brake would auto-pay.
  // Read-only and advisory — a gatherer failure answers 200 `available: false`
  // so the founder surface never 500s because Stripe hiccuped.
  app.get(
    "/api/founder/refund-guarantee/exposure",
    isAuthenticated,
    requireFounder,
    async (_req: AuthenticatedRequest, res: Response) => {
      try {
        const { gatherGuaranteeExposure } = await import("./services/refunds/guaranteeExposureFacts");
        const report = await gatherGuaranteeExposure();
        if (!report) return res.json({ available: false });
        return res.json(report);
      } catch (err) {
        logger.warn("[founder-collab] guarantee exposure unavailable", { err: String(err) });
        return res.json({ available: false });
      }
    },
  );

  app.post(
    "/api/founder/refund-requests/:id/approve",
    isAuthenticated,
    requireFounder,
    async (req: AuthenticatedRequest, res: Response) => {
      const id = Number(routeParam(req.params.id));
      if (!Number.isInteger(id) || id <= 0) return Errors.badRequest(res, "Invalid refund request id");
      try {
        const { approveRefundRequest } = await import("./services/refunds/refundQueue");
        const { actorFromRequest } = await import("./utils/auditLog");
        const outcome = await approveRefundRequest(id, getUserId(req), actorFromRequest(req));
        if (!outcome.found) return Errors.notFound(res, "Refund request");
        const r = outcome.result;
        if (r.outcome === "processed") return res.json({ ok: true, status: "processed", stripeRefundId: r.stripeRefundId, amountCents: r.amountCents, bundleErrors: r.bundleErrors, credits: r.credits });
        if (r.outcome === "not_claimable") return sendError(res, 409, "Conflict", `Refund request is ${r.status}; only a pending request can be approved`);
        if (r.outcome === "queued") return sendError(res, 409, "Conflict", `Still held (${r.brake}): ${r.reason}`);
        if (r.outcome === "retry_queued") return Errors.badGateway(res, `Failed before the refund call (nothing moved): ${r.error}`);
        return sendError(res, 409, "Uncertain", r.reason); // the refund may or may not have gone out; the request is held `uncertain` for the founder
      } catch (err) {
        return Errors.internal(res, err);
      }
    },
  );

  app.post(
    "/api/founder/refund-requests/:id/deny",
    isAuthenticated,
    requireFounder,
    async (req: AuthenticatedRequest, res: Response) => {
      const id = Number(routeParam(req.params.id));
      if (!Number.isInteger(id) || id <= 0) return Errors.badRequest(res, "Invalid refund request id");
      const reason = typeof req.body?.reason === "string" ? req.body.reason.trim() : "";
      if (!reason) return Errors.badRequest(res, "A reason is required — the customer is told it");
      try {
        const { denyRefundRequest } = await import("./services/refunds/refundQueue");
        const outcome = await denyRefundRequest(id, getUserId(req), reason);
        if (!outcome.found) return Errors.notFound(res, "Refund request");
        if (!outcome.denied) return sendError(res, 409, "Conflict", `Refund request is ${outcome.status}; only a pending request can be denied`);
        return res.json({ ok: true, status: "denied" });
      } catch (err) {
        return Errors.internal(res, err);
      }
    },
  );

  app.post(
    "/api/founder/refund-requests/:id/resolve-uncertain",
    isAuthenticated,
    requireFounder,
    async (req: AuthenticatedRequest, res: Response) => {
      const id = Number(routeParam(req.params.id));
      if (!Number.isInteger(id) || id <= 0) return Errors.badRequest(res, "Invalid refund request id");
      const outcomeFinding = req.body?.outcome;
      if (outcomeFinding !== "refunded" && outcomeFinding !== "not_refunded") {
        return Errors.badRequest(res, "outcome must be \"refunded\" or \"not_refunded\" — what Stripe actually shows");
      }
      const note = typeof req.body?.note === "string" && req.body.note.trim() ? req.body.note.trim() : "checked on Stripe";
      const stripeRefundId = typeof req.body?.stripeRefundId === "string" && req.body.stripeRefundId.trim() ? req.body.stripeRefundId.trim() : undefined;
      try {
        const { resolveUncertainRefundRequest } = await import("./services/refunds/refundQueue");
        const outcome = await resolveUncertainRefundRequest(id, getUserId(req), { outcome: outcomeFinding, note, stripeRefundId });
        if (!outcome.found) return Errors.notFound(res, "Refund request");
        if (!outcome.resolved) return sendError(res, 409, "Conflict", `Refund request is ${outcome.status}; only a request whose outcome is unknown can be resolved`);
        return res.json({ ok: true, status: outcome.status, followUpErrors: outcome.followUpErrors ?? [] });
      } catch (err) {
        return Errors.internal(res, err);
      }
    },
  );

  // ────────────────────────────────────────────────────────────────────────
  // GET /api/founder/asks/:id
  // ────────────────────────────────────────────────────────────────────────
  app.get(
    "/api/founder/asks/:id",
    isAuthenticated,
    requireFounder,
    async (req: AuthenticatedRequest, res: Response) => {
      try {
        const id = Number(routeParam(req.params.id));
        if (!Number.isFinite(id) || id <= 0) {
          return Errors.badRequest(res, "Invalid ask id");
        }
        const ask = await getAsk(id);
        if (!ask) {
          return Errors.notFound(res, "Ask");
        }
        return res.json({ ask });
      } catch (err) {
        logger.error("[founder-collab] get-ask failed", {
          err: String(err),
        });
        return Errors.internal(res, err);
      }
    },
  );

  // ────────────────────────────────────────────────────────────────────────
  // POST /api/founder/asks/:id/answer
  // ────────────────────────────────────────────────────────────────────────
  app.post(
    "/api/founder/asks/:id/answer",
    isAuthenticated,
    requireFounder,
    async (req: AuthenticatedRequest, res: Response) => {
      try {
        const id = Number(routeParam(req.params.id));
        if (!Number.isFinite(id) || id <= 0) {
          return Errors.badRequest(res, "Invalid ask id");
        }
        const { answerText, chosenOptionId, expectedBodyHash } = (req.body ?? {}) as {
          answerText?: string;
          chosenOptionId?: string;
          expectedBodyHash?: string;
        };

        try {
          await answerFounderAsk({
            askId: id,
            answerText,
            chosenOptionId,
            expectedBodyHash: typeof expectedBodyHash === "string" ? expectedBodyHash : undefined,
          });
        } catch (err) {
          return answerAskFailure(res, err);
        }

        const updated = await getAsk(id);
        return res.json({ ask: updated });
      } catch (err) {
        logger.error("[founder-collab] answer-ask failed", {
          err: String(err),
        });
        return Errors.internal(res, err);
      }
    },
  );

  // ────────────────────────────────────────────────────────────────────────
  // POST /api/founder/asks/:id/supersede
  // ────────────────────────────────────────────────────────────────────────
  app.post(
    "/api/founder/asks/:id/supersede",
    isAuthenticated,
    requireFounder,
    async (req: AuthenticatedRequest, res: Response) => {
      try {
        const id = Number(routeParam(req.params.id));
        if (!Number.isFinite(id) || id <= 0) {
          return Errors.badRequest(res, "Invalid ask id");
        }
        const { reason } = (req.body ?? {}) as { reason?: string };
        if (!reason || reason.trim().length === 0) {
          return Errors.badRequest(res, "reason is required");
        }

        try {
          await supersedeAsk(id, reason);
        } catch (err) {
          return answerAskFailure(res, err);
        }

        const updated = await getAsk(id);
        return res.json({ ask: updated });
      } catch (err) {
        logger.error("[founder-collab] supersede-ask failed", {
          err: String(err),
        });
        return Errors.internal(res, err);
      }
    },
  );

  // ────────────────────────────────────────────────────────────────────────
  // GET /api/founder/first-settlement-milestone
  // Read-only, ALERT-ONLY LLC-formation trigger fact (P1-13). Unavailable
  // is honest: never invent a settlement.
  // ────────────────────────────────────────────────────────────────────────
  app.get(
    "/api/founder/first-settlement-milestone",
    isAuthenticated,
    requireFounder,
    async (_req: AuthenticatedRequest, res: Response) => {
      try {
        const { gatherFirstSettlementMilestone } = await import(
          "./services/founder/firstSettlementMilestoneFacts"
        );
        const report = await gatherFirstSettlementMilestone();
        if (!report) return res.json({ available: false });
        return res.json({ available: true, ...report });
      } catch (err) {
        logger.warn("[founder-collab] first-settlement-milestone failed", {
          metadata: { error: err instanceof Error ? err.message : String(err) },
        });
        return res.json({ available: false });
      }
    },
  );
}
