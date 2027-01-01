/**
 * Subdivider vertical SD-7 — subdivision plans (GeoJSON storage + A/B).
 *
 * Brigid §1: "Multiple plans per parcel ('Plan A — 12 lots,' 'Plan B — 8
 * lots, two estate'), so I can A/B them. Earl will redline whichever I
 * send him; I want the previous plans intact when he comes back two weeks
 * later asking why I changed the cul-de-sac."
 *
 * Saving a new drawing keeps the one before it as its own row, listed under
 * the plan and open to look at (services/subdivision/planVersions.ts).
 */

import { isDeepStrictEqual } from "node:util";
import type { Express, Response } from "express";
import { z } from "zod";
import { and, eq, desc } from "drizzle-orm";
import { db } from "./db";
import {
  subdivisionPlans,
  properties,
  SUBDIVISION_PLAN_STATUSES,
} from "@shared/schema";
import type { AuthenticatedRequest } from "./types/request";
import { getOrganizationId, getUserId } from "./types/request";
import { isAuthenticated } from "./auth";
import { getOrCreateOrg } from "./middleware/getOrCreateOrg";
import { Errors } from "./utils/errors";
import { logger } from "./utils/logger";
import { zoneTodayIso } from "./utils/orgToday";
import { emitPlanStatusChange } from "./services/subdivisionEvents";
import { drawingColumns, livePlan, measureDrawing, SUPERSEDED, versionOf, versionsOf } from "./services/subdivision/planVersions";
import { clock } from "./utils/clock";
import { routeParam } from "./utils/routeParams";
import { refuseRedeemableDeedSpend } from "./services/tax/landExit";
import { createAuthenticatedRateLimiter } from "./middleware/rateLimit";
import {
  computeSetbackEnvelope,
  setbackEnvelopeRequestSchema,
} from "./services/subdivision/setbackEnvelope";

/** The setback route does geometry on caller-supplied shapes: cap it per user. */
export const SETBACK_ENVELOPE_PER_MINUTE = 60;
const setbackEnvelopeLimiter = createAuthenticatedRateLimiter({
  maxRequests: SETBACK_ENVELOPE_PER_MINUTE,
  windowMs: 60 * 1000,
});

const featureCollectionSchema = z.object({
  type: z.literal("FeatureCollection"),
  features: z.array(z.object({
    type: z.literal("Feature"),
    id: z.string().optional(),
    geometry: z.object({
      type: z.enum(["Polygon", "MultiPolygon", "LineString"]),
      coordinates: z.any(),
    }),
    properties: z.object({
      kind: z.enum(["parent_boundary", "road_centerline", "lot", "setback_overlay"]),
      lotNumber: z.string().optional(),
      frontageFeet: z.number().optional(),
      areaAcres: z.number().optional(),
      notes: z.string().optional(),
    }),
  })),
});

const createSchema = z.object({
  name: z.string().min(1).max(120),
  status: z.enum(SUBDIVISION_PLAN_STATUSES).default("draft"),
  geojson: featureCollectionSchema.optional(),
  notes: z.string().optional(),
});

const updateSchema = z.object({
  name: z.string().min(1).max(120).optional(),
  status: z.enum(SUBDIVISION_PLAN_STATUSES).optional(),
  geojson: featureCollectionSchema.optional(),
  notes: z.string().optional(),
});

export function registerSubdivisionPlanRoutes(app: Express): void {
  // Setback envelope for the plan editor: shrink the parent boundary inward
  // by the zoning setback and say which lots sit wholly inside it. The
  // geometry engine this needs (JSTS, behind turf's buffer) used to ship in
  // the customer bundle; it runs here instead.
  //
  // Computes on the geometry in the request body and nothing else — no plan,
  // parcel or other stored row is read, so there is nothing to scope by
  // organization beyond requiring a signed-in member of one. Size limits live
  // in the request schema; the limiter bounds how often one user can ask.
  app.post(
    "/api/subdivision/setback-envelope",
    isAuthenticated,
    getOrCreateOrg,
    setbackEnvelopeLimiter,
    async (req: AuthenticatedRequest, res: Response) => {
      try {
        const orgId = getOrganizationId(req);
        const parsed = setbackEnvelopeRequestSchema.safeParse(req.body);
        if (!parsed.success) return Errors.validationFailed(res, parsed.error.issues);

        const startedAt = clock.nowMs();
        const result = await computeSetbackEnvelope(parsed.data);
        const durationMs = clock.nowMs() - startedAt;
        const fields = {
          orgId,
          status: result.status,
          lots: parsed.data.lots.length,
          lotsUnchecked: result.counts.unchecked,
          boundaryVertices: parsed.data.boundary.reduce((n, ring) => n + ring.length, 0),
          durationMs,
        };
        if (durationMs > 1_000) logger.warn("[SD-7] setback envelope was slow", fields);
        else logger.debug("[SD-7] setback envelope computed", fields);

        return res.json(result);
      } catch (err) {
        return Errors.internal(res, err);
      }
    },
  );

  // List plans for a parent.
  app.get(
    "/api/parcels/:id/plans",
    isAuthenticated,
    getOrCreateOrg,
    async (req: AuthenticatedRequest, res: Response) => {
      try {
        const orgId = getOrganizationId(req);
        const parentId = parseInt(routeParam(req.params.id), 10);
        if (!Number.isFinite(parentId)) return Errors.badRequest(res, "Invalid parcel id");

        const plans = await db
          .select({
            id: subdivisionPlans.id,
            name: subdivisionPlans.name,
            versionNumber: subdivisionPlans.versionNumber,
            status: subdivisionPlans.status,
            geojson: subdivisionPlans.geojson,
            versionOf,
            notes: subdivisionPlans.notes,
            createdAt: subdivisionPlans.createdAt,
            updatedAt: subdivisionPlans.updatedAt,
          })
          .from(subdivisionPlans)
          .where(and(
            eq(subdivisionPlans.organizationId, orgId),
            eq(subdivisionPlans.parentParcelId, parentId),
          ))
          .orderBy(desc(subdivisionPlans.updatedAt));

        // Measured from the drawing each time, so a plan saved before lots and
        // roads were measured shows its totals too.
        const rows = plans.map(({ geojson, ...p }) => ({ ...p, ...measureDrawing(geojson) }));
        return res.json({
          plans: rows.filter((p) => p.status !== SUPERSEDED).map((p) => ({
            ...p,
            versions: rows.filter((v) => v.versionOf === p.id).sort((a, b) => b.versionNumber - a.versionNumber),
          })),
        });
      } catch (err) {
        return Errors.internal(res, err);
      }
    },
  );

  // Single plan w/ full geojson.
  app.get(
    "/api/plans/:planId",
    isAuthenticated,
    getOrCreateOrg,
    async (req: AuthenticatedRequest, res: Response) => {
      try {
        const orgId = getOrganizationId(req);
        const [plan] = await db
          .select()
          .from(subdivisionPlans)
          .where(and(
            eq(subdivisionPlans.id, routeParam(req.params.planId)),
            eq(subdivisionPlans.organizationId, orgId),
          ));
        if (!plan) return Errors.notFound(res, "Subdivision plan");
        return res.json({ plan });
      } catch (err) {
        return Errors.internal(res, err);
      }
    },
  );

  // Create.
  app.post(
    "/api/parcels/:id/plans",
    isAuthenticated,
    getOrCreateOrg,
    async (req: AuthenticatedRequest, res: Response) => {
      try {
        const orgId = getOrganizationId(req);
        const userId = getUserId(req);
        const parentId = parseInt(routeParam(req.params.id), 10);
        if (!Number.isFinite(parentId)) return Errors.badRequest(res, "Invalid parcel id");

        const parsed = createSchema.safeParse(req.body);
        if (!parsed.success) return Errors.validationFailed(res, parsed.error.issues);

        const [parent] = await db
          .select({ id: properties.id })
          .from(properties)
          .where(and(eq(properties.id, parentId), eq(properties.organizationId, orgId)));
        if (!parent) return Errors.notFound(res, "Parcel");
        // V-Tax-1 T4b: no plat spend on a parcel still held by a tax position.
        if (!(await refuseRedeemableDeedSpend(res, orgId, parentId, "A subdivision plan"))) return;

        const [plan] = await db.insert(subdivisionPlans).values({
          organizationId: orgId,
          parentParcelId: parentId,
          name: parsed.data.name,
          status: parsed.data.status,
          geojson: parsed.data.geojson ?? null,
          ...drawingColumns(parsed.data.geojson),
          notes: parsed.data.notes ?? null,
          createdBy: userId,
        }).returning();

        logger.info("[SD-7] subdivision plan created", { orgId, userId, parentId, planId: plan.id });
        return res.status(201).json({ plan });
      } catch (err) {
        return Errors.internal(res, err);
      }
    },
  );

  // Update. A changed drawing gets the next version number, and the drawing it
  // replaces is kept as its own row first (Brigid: keep previous plans intact
  // when Earl comes back two weeks later asking why I changed the cul-de-sac).
  app.patch(
    "/api/plans/:planId",
    isAuthenticated,
    getOrCreateOrg,
    async (req: AuthenticatedRequest, res: Response) => {
      try {
        const orgId = getOrganizationId(req);
        const parsed = updateSchema.safeParse(req.body);
        if (!parsed.success) return Errors.validationFailed(res, parsed.error.issues);

        const planId = routeParam(req.params.planId);
        const [found] = await db
          .select({ parentParcelId: subdivisionPlans.parentParcelId, status: subdivisionPlans.status })
          .from(subdivisionPlans)
          .where(and(eq(subdivisionPlans.id, planId), eq(subdivisionPlans.organizationId, orgId)));
        if (!found) return Errors.notFound(res, "Subdivision plan");
        if (found.status === SUPERSEDED) {
          return Errors.conflict(res, "This is an earlier version, kept as it was. Open the plan itself to change it.");
        }
        if (!(await refuseRedeemableDeedSpend(res, orgId, found.parentParcelId, "Changing a subdivision plan"))) return;

        const { geojson, ...fields } = parsed.data;
        const saved = await db.transaction(async (tx) => {
          // Held until saved, so two people saving at once each keep the drawing they replace.
          const [before] = await tx
            .select()
            .from(subdivisionPlans)
            .where(and(eq(subdivisionPlans.id, planId), eq(subdivisionPlans.organizationId, orgId), livePlan()))
            .for("update");
          if (!before) return null;
          const redrawn = geojson !== undefined && !isDeepStrictEqual(geojson, before.geojson);
          if (redrawn && before.geojson?.features?.length) {
            await tx.insert(subdivisionPlans).values({
              organizationId: orgId,
              parentParcelId: before.parentParcelId,
              name: before.name,
              versionNumber: before.versionNumber,
              status: SUPERSEDED,
              geojson: { ...before.geojson, versionOf: before.id },
              lotCount: before.lotCount,
              totalRoadFeet: before.totalRoadFeet,
              totalAcres: before.totalAcres,
              notes: before.notes,
              createdBy: before.createdBy,
              createdAt: before.createdAt,
              updatedAt: before.updatedAt,
            });
          }
          const [after] = await tx
            .update(subdivisionPlans)
            .set({
              ...fields,
              ...(redrawn ? { geojson, versionNumber: before.versionNumber + 1, ...drawingColumns(geojson) } : {}),
              updatedAt: clock.now(),
            })
            .where(and(eq(subdivisionPlans.id, planId), eq(subdivisionPlans.organizationId, orgId)))
            .returning();
          return { before, after };
        });
        if (!saved) return Errors.notFound(res, "Subdivision plan");
        const { before: existing, after: updated } = saved;

        // Resolve the parent parcel (real properties.* columns) so the plan
        // lifecycle emitter can label the parcel + carry county/state. address
        // is nullable; the emitter falls back to county/state, never a
        // fabricated address.
        const [parentProperty] = await db
          .select({
            address: properties.address,
            county: properties.county,
            state: properties.state,
          })
          .from(properties)
          .where(and(eq(properties.id, existing.parentParcelId), eq(properties.organizationId, orgId)));

        // SD-7 audit Wave 1 (beta→core): fire plat.submitted on a genuine
        // →county_submitted transition and subdivision.phase_recorded on a
        // genuine →recorded transition (pre-image = existing.status). Recording
        // emits from THIS path only — the permit-gate plat_recorded/assessor_split
        // gates are deliberately not wired, so a recording never emits twice.
        // Fire-and-forget: emitPlanStatusChange never throws.
        emitPlanStatusChange(existing.status, updated, parentProperty, {
          parentParcelId: existing.parentParcelId,
          today: zoneTodayIso(req.organization?.timezone),
        });

        return res.json({ plan: updated });
      } catch (err) {
        return Errors.internal(res, err);
      }
    },
  );

  // Delete (typically status=abandoned is preferable, but allow hard-delete
  // for never-shared drafts). Its earlier drawings go with it.
  app.delete(
    "/api/plans/:planId",
    isAuthenticated,
    getOrCreateOrg,
    async (req: AuthenticatedRequest, res: Response) => {
      try {
        const orgId = getOrganizationId(req);
        const deleted = await db.transaction(async (tx) => {
          const [plan] = await tx
            .delete(subdivisionPlans)
            .where(and(
              eq(subdivisionPlans.id, routeParam(req.params.planId)),
              eq(subdivisionPlans.organizationId, orgId),
              livePlan(),
            ))
            .returning({ id: subdivisionPlans.id });
          if (plan) await tx.delete(subdivisionPlans).where(and(eq(subdivisionPlans.organizationId, orgId), versionsOf(plan.id)));
          return plan;
        });
        if (!deleted) return Errors.notFound(res, "Subdivision plan");
        return res.json({ deleted: true, id: deleted.id });
      } catch (err) {
        return Errors.internal(res, err);
      }
    },
  );
}
