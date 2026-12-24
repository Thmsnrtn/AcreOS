/**
 * The end of a bought note, its way back, and its paid-through date. Three
 * writes on `acquired_notes`; the rules live in services/notes/noteLifecycle.ts.
 * Same permission as the note edit and payment routes: owner or admin.
 *
 *   POST /api/notes/:id/mark-sold     sale date, price if known
 *   POST /api/notes/:id/paid-through  correct it (or a missing first payment date)
 *   POST /api/notes/:id/reopen        undo an ending
 *
 * Closing a loss-mit case (PATCH /api/loss-mit-cases/:id, routes-notes.ts) is
 * how a note is modified, foreclosed or written off.
 */
import type { Express, Response } from "express";
import { z } from "zod";
import { isCalendarDate } from "@shared/dates/calendar";
import type { AcquiredNote } from "@shared/schema/notes-vertical";
import { isAuthenticated } from "./auth";
import { getOrCreateOrg } from "./middleware/getOrCreateOrg";
import { requireRole } from "./middleware/roleGuard";
import { getOrganizationId, getUserId, type AuthenticatedRequest } from "./types/request";
import { isUuidShape } from "./services/notePaymentMath";
import { correctPaidThrough, markNoteSold, reopenNote, type Refused } from "./services/notes/noteLifecycle";
import { Errors } from "./utils/errors";
import { logger } from "./utils/logger";
import { routeParam } from "./utils/routeParams";

const day = (what: string) => z.string().refine((v) => isCalendarDate(v), `Enter a real date for the ${what}.`);
const reason = z.string().trim().min(1, "Say why, so the history makes sense later.").max(2_000);

/** New terms sent with a case closed as modified. A term left out is unchanged. */
export const modifiedTermsSchema = z
  .object({
    interestRateBps: z.number().int().min(0).max(100_000).optional(),
    paymentAmountCents: z.number().int().positive().optional(),
    maturityDate: day("maturity date").optional(),
    nextPaymentDate: day("next due date").optional(),
    effectiveDate: day("start of the new terms").optional(),
  })
  .strict();

const markSoldSchema = z
  .object({
    saleDate: day("sale date"),
    /** Left out or null = not known. It stays unknown. */
    salePriceCents: z.number().int().positive().nullish(),
    reason: z.string().trim().max(2_000).optional(),
  })
  .strict();

const paidThroughSchema = z
  .object({
    paidThroughDate: day("paid-through date").optional(),
    firstPaymentDate: day("first payment date").optional(),
    reason,
  })
  .strict()
  .refine((b) => b.paidThroughDate || b.firstPaymentDate, "Enter the paid-through date.");

const reopenSchema = z.object({ paidThroughDate: day("paid-through date").optional(), reason }).strict();

/** One reply for every refused change: the reason, in words, and nothing written. */
export function sendRefused(res: Response, r: Refused): void {
  if (r.kind === "not_found") return Errors.notFound(res, r.message);
  const said = `${r.message} Nothing was changed.`;
  return r.kind === "conflict" ? Errors.conflict(res, said, r.details) : Errors.unprocessable(res, said, r.details);
}

const safeNote = ({ payerEncryptedTin: _stripped, ...safe }: AcquiredNote) => safe;

export function registerNoteLifecycleRoutes(app: Express): void {
  const ownerOrAdmin = requireRole(["owner", "admin"]);

  app.post("/api/notes/:id/mark-sold", isAuthenticated, getOrCreateOrg, ownerOrAdmin, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const noteId = routeParam(req.params.id);
      if (!isUuidShape(noteId)) return Errors.notFound(res, "Note");
      const parsed = markSoldSchema.safeParse(req.body ?? {});
      if (!parsed.success) return Errors.validationFailed(res, parsed.error.flatten());
      const outcome = await markNoteSold({
        orgId: getOrganizationId(req),
        noteId,
        actor: getUserId(req),
        saleDate: parsed.data.saleDate,
        salePriceCents: parsed.data.salePriceCents ?? null,
        reason: parsed.data.reason || null,
      });
      if (!outcome.ok) return sendRefused(res, outcome);
      return res.json({ note: safeNote(outcome.note) });
    } catch (err) {
      logger.error("notes.markSold failed", err instanceof Error ? err : undefined);
      return Errors.internal(res, err);
    }
  });

  app.post("/api/notes/:id/paid-through", isAuthenticated, getOrCreateOrg, ownerOrAdmin, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const noteId = routeParam(req.params.id);
      if (!isUuidShape(noteId)) return Errors.notFound(res, "Note");
      const parsed = paidThroughSchema.safeParse(req.body ?? {});
      if (!parsed.success) return Errors.validationFailed(res, parsed.error.flatten());
      const outcome = await correctPaidThrough({ orgId: getOrganizationId(req), noteId, actor: getUserId(req), ...parsed.data });
      if (!outcome.ok) return sendRefused(res, outcome);
      return res.json({ note: safeNote(outcome.note) });
    } catch (err) {
      logger.error("notes.paidThrough failed", err instanceof Error ? err : undefined);
      return Errors.internal(res, err);
    }
  });

  app.post("/api/notes/:id/reopen", isAuthenticated, getOrCreateOrg, ownerOrAdmin, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const noteId = routeParam(req.params.id);
      if (!isUuidShape(noteId)) return Errors.notFound(res, "Note");
      const parsed = reopenSchema.safeParse(req.body ?? {});
      if (!parsed.success) return Errors.validationFailed(res, parsed.error.flatten());
      const outcome = await reopenNote({ orgId: getOrganizationId(req), noteId, actor: getUserId(req), ...parsed.data });
      if (!outcome.ok) return sendRefused(res, outcome);
      return res.json({ note: safeNote(outcome.note) });
    } catch (err) {
      logger.error("notes.reopen failed", err instanceof Error ? err : undefined);
      return Errors.internal(res, err);
    }
  });
}
