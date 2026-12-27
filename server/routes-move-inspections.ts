/**
 * Buy-and-hold vertical BH-4 — move-in / move-out inspections.
 *
 * Imelda §8.1: "Lowest effort, highest visible value. The infra exists.
 * Add a 'tenant signature' step (use the existing HMAC signing) and an
 * attachment to a property record. Even without a tenant entity, this is
 * shippable in 2 weeks and gives every landlord a reason to keep the app
 * on their phone. Wedge feature."
 *
 * GET    /api/properties/:id/inspections     — list per property
 * GET    /api/inspections/:id                — single
 * POST   /api/properties/:id/inspections     — create
 * PATCH  /api/inspections/:id                — update (checklist + photos)
 * POST   /api/inspections/:id/sign-tenant    — record tenant signature
 * POST   /api/inspections/:id/sign-landlord  — record landlord signature
 * POST   /api/inspections/:id/reconcile-deposit — apply damages to deposit
 */

import type { Express, Response } from "express";
import { z } from "zod";
import { and, eq, desc, isNull } from "drizzle-orm";
import { db } from "./db";
import {
  moveInspections,
  securityDeposits,
  rentalLeases,
  properties,
  INSPECTION_KINDS,
} from "@shared/schema";
import type { AuthenticatedRequest } from "./types/request";
import { getOrganizationId, getUserId } from "./types/request";
import { isAuthenticated } from "./auth";
import { getOrCreateOrg } from "./middleware/getOrCreateOrg";
import { Errors } from "./utils/errors";
import { logger } from "./utils/logger";
import { startDepositClock } from "./services/rental/depositClock";
import { clock as appClock } from "./utils/clock";
import { routeParam } from "./utils/routeParams";

const checklistItemSchema = z.object({
  area: z.string(),
  condition: z.enum(["excellent", "good", "fair", "damaged"]),
  notes: z.string().optional(),
  photoCount: z.number().int().nonnegative().optional(),
});

const photoSchema = z.object({
  url: z.string(),
  caption: z.string().optional(),
  area: z.string().optional(),
  timestamp: z.string().optional(),
});

const inspectionSchema = z.object({
  kind: z.enum(INSPECTION_KINDS),
  inspectionDate: z.string(),
  conductedBy: z.string().optional(),
  leaseId: z.string().uuid().optional(),
  tenantId: z.string().uuid().optional(),
  checklist: z.array(checklistItemSchema).default([]),
  photos: z.array(photoSchema).default([]),
  notes: z.string().optional(),
});

const updateSchema = inspectionSchema.partial();

const reconcileSchema = z.object({
  deductions: z.array(z.object({
    description: z.string(),
    amountCents: z.coerce.number().int().nonnegative(),
    category: z.string().optional(),
  })),
});

export function registerMoveInspectionRoutes(app: Express): void {
  app.get("/api/properties/:id/inspections", isAuthenticated, getOrCreateOrg, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const orgId = getOrganizationId(req);
      const propId = parseInt(routeParam(req.params.id), 10);
      const rows = await db.select().from(moveInspections)
        .where(and(eq(moveInspections.propertyId, propId), eq(moveInspections.organizationId, orgId)))
        .orderBy(desc(moveInspections.inspectionDate));
      return res.json({ inspections: rows });
    } catch (err) {
      return Errors.internal(res, err);
    }
  });

  app.get("/api/inspections/:id", isAuthenticated, getOrCreateOrg, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const orgId = getOrganizationId(req);
      const [row] = await db.select().from(moveInspections)
        .where(and(eq(moveInspections.id, routeParam(req.params.id)), eq(moveInspections.organizationId, orgId)));
      if (!row) return Errors.notFound(res, "Inspection");
      return res.json({ inspection: row });
    } catch (err) {
      return Errors.internal(res, err);
    }
  });

  app.post("/api/properties/:id/inspections", isAuthenticated, getOrCreateOrg, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const orgId = getOrganizationId(req);
      const userId = getUserId(req);
      const propId = parseInt(routeParam(req.params.id), 10);
      const parsed = inspectionSchema.safeParse(req.body);
      if (!parsed.success) return Errors.validationFailed(res, parsed.error.issues);

      const [prop] = await db.select({ id: properties.id }).from(properties)
        .where(and(eq(properties.id, propId), eq(properties.organizationId, orgId)));
      if (!prop) return Errors.notFound(res, "Property");

      const [created] = await db.insert(moveInspections).values({
        organizationId: orgId,
        propertyId: propId,
        leaseId: parsed.data.leaseId ?? null,
        tenantId: parsed.data.tenantId ?? null,
        kind: parsed.data.kind,
        inspectionDate: parsed.data.inspectionDate,
        conductedBy: parsed.data.conductedBy ?? userId,
        checklist: parsed.data.checklist,
        photos: parsed.data.photos,
        // S4 0085 companion (write-path fix): photo_count is derived
        // server-side from the photos array it summarises. Before this,
        // created rows took the column default 0 even with photos
        // attached, and only the (previously unmirrored) 0085 backfill
        // ever reconciled the count.
        photoCount: parsed.data.photos.length,
        notes: parsed.data.notes ?? null,
      }).returning();

      logger.info("[BH-4] inspection created", { orgId, userId, inspectionId: created.id, kind: parsed.data.kind });
      return res.status(201).json({ inspection: created });
    } catch (err) {
      return Errors.internal(res, err);
    }
  });

  app.patch("/api/inspections/:id", isAuthenticated, getOrCreateOrg, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const orgId = getOrganizationId(req);
      const parsed = updateSchema.safeParse(req.body);
      if (!parsed.success) return Errors.validationFailed(res, parsed.error.issues);

      const updates: Record<string, unknown> = { updatedAt: appClock.now() };
      for (const k of Object.keys(parsed.data) as Array<keyof typeof parsed.data>) {
        if (parsed.data[k] !== undefined) updates[k] = parsed.data[k];
      }
      // S4 0085 companion: when a PATCH replaces the photos array
      // without an explicit photoCount, derive the count from the new
      // array so the column cannot drift from what it summarises. An
      // explicitly sent photoCount still wins.
      if (updates.photos !== undefined && updates.photoCount === undefined) {
        updates.photoCount = (updates.photos as unknown[]).length;
      }
      const [updated] = await db.update(moveInspections).set(updates)
        .where(and(eq(moveInspections.id, routeParam(req.params.id)), eq(moveInspections.organizationId, orgId)))
        .returning();
      if (!updated) return Errors.notFound(res, "Inspection");
      return res.json({ inspection: updated });
    } catch (err) {
      return Errors.internal(res, err);
    }
  });

  app.post("/api/inspections/:id/sign-tenant", isAuthenticated, getOrCreateOrg, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const orgId = getOrganizationId(req);
      const [updated] = await db.update(moveInspections)
        .set({ tenantSignedAt: appClock.now(), updatedAt: appClock.now() })
        .where(and(eq(moveInspections.id, routeParam(req.params.id)), eq(moveInspections.organizationId, orgId)))
        .returning();
      if (!updated) return Errors.notFound(res, "Inspection");
      return res.json({ inspection: updated });
    } catch (err) {
      return Errors.internal(res, err);
    }
  });

  app.post("/api/inspections/:id/sign-landlord", isAuthenticated, getOrCreateOrg, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const orgId = getOrganizationId(req);
      const [updated] = await db.update(moveInspections)
        .set({ landlordSignedAt: appClock.now(), updatedAt: appClock.now() })
        .where(and(eq(moveInspections.id, routeParam(req.params.id)), eq(moveInspections.organizationId, orgId)))
        .returning();
      if (!updated) return Errors.notFound(res, "Inspection");
      return res.json({ inspection: updated });
    } catch (err) {
      return Errors.internal(res, err);
    }
  });

  // Reconcile a move-out inspection against the lease's security deposit.
  app.post("/api/inspections/:id/reconcile-deposit", isAuthenticated, getOrCreateOrg, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const orgId = getOrganizationId(req);
      const userId = getUserId(req);
      const parsed = reconcileSchema.safeParse(req.body);
      if (!parsed.success) return Errors.validationFailed(res, parsed.error.issues);

      const [insp] = await db.select().from(moveInspections)
        .where(and(eq(moveInspections.id, routeParam(req.params.id)), eq(moveInspections.organizationId, orgId)));
      if (!insp) return Errors.notFound(res, "Inspection");
      if (insp.kind !== "move_out") return Errors.badRequest(res, "Only move-out inspections can reconcile deposits");
      if (!insp.leaseId) return Errors.badRequest(res, "Inspection is not linked to a lease");

      const [deposit] = await db.select().from(securityDeposits)
        .where(and(eq(securityDeposits.leaseId, insp.leaseId), eq(securityDeposits.organizationId, orgId)));
      if (!deposit) return Errors.notFound(res, "Security deposit (initialize the deposit on the lease first)");

      const totalDeductions = parsed.data.deductions.reduce((s, d) => s + d.amountCents, 0);
      const refundCents = Math.max(0, deposit.heldCents - totalDeductions);

      // What this writes is worked out. Once the operator has recorded what they
      // really returned, or the statement they delivered, that record stands: it
      // is corrected on the rent roll, never overwritten from here.
      const [updatedDeposit] = await db.update(securityDeposits).set({
        moveOutInspectionId: insp.id,
        deductions: parsed.data.deductions,
        deductionsTotalCents: totalDeductions,
        refundCents,
        updatedAt: appClock.now(),
      }).where(and(
        eq(securityDeposits.id, deposit.id),
        eq(securityDeposits.organizationId, orgId),
        isNull(securityDeposits.refundedAt),
        isNull(securityDeposits.dispositionLetterDeliveredAt),
      )).returning();
      if (!updatedDeposit) {
        return Errors.conflict(
          res,
          "This deposit is already recorded as returned or itemized, so nothing was changed. To correct it, open the deposit on the rent roll. To work it out again from this inspection, clear that record first.",
          { code: "DEPOSIT_ALREADY_RECORDED" },
        );
      }

      // Stamp the inspection with damages total.
      await db.update(moveInspections).set({
        damagesTotalCents: totalDeductions,
        updatedAt: appClock.now(),
      }).where(eq(moveInspections.id, insp.id));

      // THE statutory clock trigger. `security_deposits.statutory_deadline` had
      // no writer anywhere in the repo, so the deadline that carries the largest
      // landlord/tenant exposure there is (forfeiture of the right to withhold
      // ANYTHING, plus statutory damages) rendered blank — which reads to an
      // operator as "no clock is running". Reconciling a move-out inspection is
      // the moment we know both the move-out date AND the deduction posture
      // (several states run a shorter window when nothing is withheld), so the
      // clock is set here, from the inspection's own date.
      //
      // Awaited, not fire-and-forget: the response reports the deadline, and a
      // deadline the caller is told about must actually be persisted. Where the
      // jurisdiction has no encoded rule the deadline stays NULL and
      // `unknownReason` carries the sentence to render — never a guessed 30 days.
      const clock = await startDepositClock({
        organizationId: orgId,
        leaseId: insp.leaseId,
        moveOutDate: String(insp.inspectionDate).slice(0, 10),
        trigger: "reconciliation",
        userId,
      });

      logger.info("[BH-4] deposit reconciled", {
        orgId,
        userId,
        inspectionId: insp.id,
        totalDeductions,
        refundCents,
        statutoryDeadline: clock.deadline?.deadlineDate ?? null,
        deadlineKnown: clock.deadline?.known ?? null,
      });
      return res.json({
        deposit: updatedDeposit,
        refundCents,
        totalDeductions,
        statutoryDeadline: clock.deadline,
        countdown: clock.countdown,
      });
    } catch (err) {
      return Errors.internal(res, err);
    }
  });
}
