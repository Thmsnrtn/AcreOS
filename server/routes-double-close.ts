/**
 * Double-close deals (W-3) — A→B + B→C linked structure.
 *
 * Trey: "I have to buy at 9 AM and sell at 9:01 AM through a transactional
 * funder. AcreOS doesn't have a double-close flow."
 *
 * Endpoints:
 *   GET    /api/double-close                — list, optional status filter
 *   GET    /api/double-close/:id            — detail
 *   POST   /api/double-close                — create
 *   PATCH  /api/double-close/:id            — update fields / advance status
 *   DELETE /api/double-close/:id            — drop (rare)
 */

import type { Express, Response } from "express";
import { z } from "zod";
import { and, asc, eq } from "drizzle-orm";
import { db } from "./db";
import {
  doubleCloseDeals,
  DOUBLE_CLOSE_STATUSES,
  type DoubleCloseStatus,
} from "@shared/schema";
import type { AuthenticatedRequest } from "./types/request";
import { getOrganizationId } from "./types/request";
import { isAuthenticated } from "./auth";
import { getOrCreateOrg } from "./middleware/getOrCreateOrg";
import { requireRole } from "./middleware/roleGuard";
import { Errors } from "./utils/errors";
import { logger } from "./utils/logger";
import { clock } from "./utils/clock";
import { routeParam } from "./utils/routeParams";
import { assertEntityBelongsToOrg } from "./utils/orgScope";
import { doubleCloseNet } from "@shared/wholesale/doubleCloseNet";
import { isCalendarDate } from "@shared/dates/calendar";

const reasonEnum = z.enum([
  "state_restriction",
  "non_assignable_contract",
  "fha_financed",
  "operator_choice",
  "other",
]);

const calendarDate = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "Date must be YYYY-MM-DD")
  .refine((v) => isCalendarDate(v), "Must be a real calendar date");

// Every optional field takes null: an edit has to be able to clear a value
// recorded by mistake, and an absent field means "unchanged".
const recordSchema = z.object({
  propertyId: z.number().int().positive().nullable().optional(),
  reason: reasonEnum,
  aSellerName: z.string().min(1).max(240),
  aSidePurchasePriceCents: z.number().int().nonnegative(),
  aSideContractDate: calendarDate.nullable().optional(),
  aSideClosingDate: calendarDate.nullable().optional(),
  aSideTitleCompany: z.string().max(240).nullable().optional(),
  bcBuyerName: z.string().max(240).nullable().optional(),
  bcSidePurchasePriceCents: z.number().int().nonnegative().nullable().optional(),
  bcSideContractDate: calendarDate.nullable().optional(),
  bcSideClosingDate: calendarDate.nullable().optional(),
  bcSideTitleCompany: z.string().max(240).nullable().optional(),
  transactionalFunderName: z.string().max(240).nullable().optional(),
  transactionalFunderFeeCents: z.number().int().nonnegative().nullable().optional(),
  transactionalFunderRateBps: z.number().int().min(0).max(10_000).nullable().optional(),
  state: z.string().length(2).nullable().optional(),
  notes: z.string().max(8_000).nullable().optional(),
});
// The default belongs to create alone. Under Zod 4 a `.partial()` keeps
// defaults, so with it in the shared schema a PATCH that advanced only the
// status rewrote the recorded reason to "operator_choice".
const createSchema = recordSchema.extend({ reason: reasonEnum.default("operator_choice") });
const patchSchema = recordSchema.partial().extend({
  status: z.enum(DOUBLE_CLOSE_STATUSES).optional(),
});

/** A linked property must be the org's own; answers 404 and returns false when it is not. */
async function refuseForeignProperty(res: Response, propertyId: number | null | undefined, orgId: number): Promise<boolean> {
  if (propertyId == null || (await assertEntityBelongsToOrg("property", propertyId, orgId))) return true;
  Errors.notFound(res, "Property");
  return false;
}

export function registerDoubleCloseRoutes(app: Express): void {
  const ownerOrAdmin = requireRole(["owner", "admin"]);

  // ── List ──────────────────────────────────────────────────────────────────
  app.get(
    "/api/double-close",
    isAuthenticated,
    getOrCreateOrg,
    ownerOrAdmin,
    async (req: AuthenticatedRequest, res: Response) => {
      try {
        const orgId = getOrganizationId(req);
        const status = typeof req.query.status === "string" ? req.query.status : undefined;
        const conds = [eq(doubleCloseDeals.organizationId, orgId)];
        if (status && (DOUBLE_CLOSE_STATUSES as readonly string[]).includes(status)) {
          conds.push(eq(doubleCloseDeals.status, status as DoubleCloseStatus));
        }
        const rows = await db
          .select()
          .from(doubleCloseDeals)
          .where(and(...conds))
          .orderBy(asc(doubleCloseDeals.aSideClosingDate));
        return res.json({ deals: rows });
      } catch (err) {
        logger.error("doubleClose.list failed", err instanceof Error ? err : undefined);
        return Errors.internal(res, err);
      }
    },
  );

  // ── Detail ────────────────────────────────────────────────────────────────
  app.get(
    "/api/double-close/:id",
    isAuthenticated,
    getOrCreateOrg,
    ownerOrAdmin,
    async (req: AuthenticatedRequest, res: Response) => {
      try {
        const orgId = getOrganizationId(req);
        const [row] = await db
          .select()
          .from(doubleCloseDeals)
          .where(and(eq(doubleCloseDeals.id, routeParam(req.params.id)), eq(doubleCloseDeals.organizationId, orgId)))
          .limit(1);
        if (!row) return Errors.notFound(res, "Double-close deal");
        // Derived, not stored: the row stays authoritative on its inputs. With
        // no funder fee recorded the net is null and only the figure before
        // that fee is known (shared/wholesale/doubleCloseNet.ts).
        return res.json({ deal: row, ...doubleCloseNet(row) });
      } catch (err) {
        logger.error("doubleClose.get failed", err instanceof Error ? err : undefined);
        return Errors.internal(res, err);
      }
    },
  );

  // ── Create ────────────────────────────────────────────────────────────────
  app.post(
    "/api/double-close",
    isAuthenticated,
    getOrCreateOrg,
    ownerOrAdmin,
    async (req: AuthenticatedRequest, res: Response) => {
      try {
        const orgId = getOrganizationId(req);
        const parsed = createSchema.safeParse(req.body);
        if (!parsed.success) return Errors.validationFailed(res, parsed.error.flatten());
        if (!(await refuseForeignProperty(res, parsed.data.propertyId, orgId))) return;
        const [row] = await db
          .insert(doubleCloseDeals)
          .values({ organizationId: orgId, ...parsed.data })
          .returning();
        return res.status(201).json({ deal: row });
      } catch (err) {
        logger.error("doubleClose.create failed", err instanceof Error ? err : undefined);
        return Errors.internal(res, err);
      }
    },
  );

  // ── Patch ─────────────────────────────────────────────────────────────────
  app.patch(
    "/api/double-close/:id",
    isAuthenticated,
    getOrCreateOrg,
    ownerOrAdmin,
    async (req: AuthenticatedRequest, res: Response) => {
      try {
        const orgId = getOrganizationId(req);
        const parsed = patchSchema.safeParse(req.body);
        if (!parsed.success) return Errors.validationFailed(res, parsed.error.flatten());
        if (!(await refuseForeignProperty(res, parsed.data.propertyId, orgId))) return;
        const [row] = await db
          .update(doubleCloseDeals)
          .set({ ...parsed.data, updatedAt: clock.now() })
          .where(and(eq(doubleCloseDeals.id, routeParam(req.params.id)), eq(doubleCloseDeals.organizationId, orgId)))
          .returning();
        if (!row) return Errors.notFound(res, "Double-close deal");
        return res.json({ deal: row });
      } catch (err) {
        logger.error("doubleClose.patch failed", err instanceof Error ? err : undefined);
        return Errors.internal(res, err);
      }
    },
  );

  // ── Delete ────────────────────────────────────────────────────────────────
  app.delete(
    "/api/double-close/:id",
    isAuthenticated,
    getOrCreateOrg,
    ownerOrAdmin,
    async (req: AuthenticatedRequest, res: Response) => {
      try {
        const orgId = getOrganizationId(req);
        const [row] = await db
          .delete(doubleCloseDeals)
          .where(and(eq(doubleCloseDeals.id, routeParam(req.params.id)), eq(doubleCloseDeals.organizationId, orgId)))
          .returning();
        if (!row) return Errors.notFound(res, "Double-close deal");
        return res.json({ deleted: true });
      } catch (err) {
        logger.error("doubleClose.delete failed", err instanceof Error ? err : undefined);
        return Errors.internal(res, err);
      }
    },
  );
}
