/**
 * Subdivider vertical SD-7 — subdivision plans (GeoJSON storage + A/B).
 *
 * Brigid §1: "Multiple plans per parcel ('Plan A — 12 lots,' 'Plan B — 8
 * lots, two estate'), so I can A/B them. Earl will redline whichever I
 * send him; I want the previous plans intact when he comes back two weeks
 * later asking why I changed the cul-de-sac."
 *
 * The polygon-draw UI on the map (mapbox-gl-draw integration) is a
 * separate frontend deliverable; this PR ships the persistence layer and
 * a list/get/save API surface so plans can be created, named, versioned,
 * and switched between status states (draft / engineer_review /
 * county_submitted / recorded / abandoned).
 */

import type { Express, Response } from "express";
import { z } from "zod";
import { and, eq, asc, desc } from "drizzle-orm";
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

function summarizeGeojson(gj: z.infer<typeof featureCollectionSchema>): { lotCount: number; totalRoadFeet: number; totalAcres: number } {
  let lotCount = 0;
  let totalRoadFeet = 0;
  let totalAcres = 0;
  if (!gj?.features) return { lotCount, totalRoadFeet, totalAcres };
  for (const f of gj.features) {
    const k = f.properties?.kind;
    if (k === "lot") {
      lotCount++;
      const a = f.properties?.areaAcres;
      if (typeof a === "number" && Number.isFinite(a)) totalAcres += a;
    }
    if (k === "road_centerline") {
      const ft = f.properties?.frontageFeet;
      if (typeof ft === "number" && Number.isFinite(ft)) totalRoadFeet += ft;
    }
  }
  return { lotCount, totalRoadFeet, totalAcres };
}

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
            lotCount: subdivisionPlans.lotCount,
            totalAcres: subdivisionPlans.totalAcres,
            totalRoadFeet: subdivisionPlans.totalRoadFeet,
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

        return res.json({ plans });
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

        const summary = parsed.data.geojson ? summarizeGeojson(parsed.data.geojson) : { lotCount: 0, totalRoadFeet: 0, totalAcres: 0 };

        const [plan] = await db.insert(subdivisionPlans).values({
          organizationId: orgId,
          parentParcelId: parentId,
          name: parsed.data.name,
          status: parsed.data.status,
          geojson: parsed.data.geojson ?? null,
          lotCount: summary.lotCount || null,
          totalRoadFeet: summary.totalRoadFeet || null,
          totalAcres: summary.totalAcres > 0 ? String(summary.totalAcres) : null,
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

  // Update — bumps version_number when geojson changes (Brigid: keep previous
  // plans intact when Earl comes back two weeks later asking why I changed
  // the cul-de-sac).
  app.patch(
    "/api/plans/:planId",
    isAuthenticated,
    getOrCreateOrg,
    async (req: AuthenticatedRequest, res: Response) => {
      try {
        const orgId = getOrganizationId(req);
        const parsed = updateSchema.safeParse(req.body);
        if (!parsed.success) return Errors.validationFailed(res, parsed.error.issues);

        const [existing] = await db
          .select()
          .from(subdivisionPlans)
          .where(and(
            eq(subdivisionPlans.id, routeParam(req.params.planId)),
            eq(subdivisionPlans.organizationId, orgId),
          ));
        if (!existing) return Errors.notFound(res, "Subdivision plan");
        if (!(await refuseRedeemableDeedSpend(res, orgId, existing.parentParcelId, "Changing a subdivision plan"))) return;

        const updates: Record<string, unknown> = { updatedAt: clock.now() };
        if (parsed.data.name !== undefined) updates.name = parsed.data.name;
        if (parsed.data.status !== undefined) updates.status = parsed.data.status;
        if (parsed.data.notes !== undefined) updates.notes = parsed.data.notes;
        if (parsed.data.geojson !== undefined) {
          updates.geojson = parsed.data.geojson;
          updates.versionNumber = existing.versionNumber + 1;
          const s = summarizeGeojson(parsed.data.geojson);
          updates.lotCount = s.lotCount || null;
          updates.totalRoadFeet = s.totalRoadFeet || null;
          updates.totalAcres = s.totalAcres > 0 ? String(s.totalAcres) : null;
        }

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
          .where(eq(properties.id, existing.parentParcelId));

        const [updated] = await db
          .update(subdivisionPlans)
          .set(updates)
          .where(eq(subdivisionPlans.id, existing.id))
          .returning();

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
  // for never-shared drafts).
  app.delete(
    "/api/plans/:planId",
    isAuthenticated,
    getOrCreateOrg,
    async (req: AuthenticatedRequest, res: Response) => {
      try {
        const orgId = getOrganizationId(req);
        const [deleted] = await db
          .delete(subdivisionPlans)
          .where(and(
            eq(subdivisionPlans.id, routeParam(req.params.planId)),
            eq(subdivisionPlans.organizationId, orgId),
          ))
          .returning({ id: subdivisionPlans.id });
        if (!deleted) return Errors.notFound(res, "Subdivision plan");
        return res.json({ deleted: true, id: deleted.id });
      } catch (err) {
        return Errors.internal(res, err);
      }
    },
  );
}
