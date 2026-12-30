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
 * PATCH  /api/inspections/:id                — correct it (clears the signed marks)
 * POST   /api/inspections/:id/photos         — add photos
 * POST   /api/inspections/:id/sign-tenant    — the operator says the tenant signed it on paper
 * POST   /api/inspections/:id/sign-landlord  — the same for the landlord
 * POST   /api/inspections/:id/reconcile-deposit — apply damages to deposit
 */

import { randomUUID } from "node:crypto";
import type { Express, Response } from "express";
import { z } from "zod";
import { and, asc, eq, desc, isNull } from "drizzle-orm";
import { db } from "./db";
import {
  moveInspections,
  securityDeposits,
  rentalLeases,
  leaseTenants,
  properties,
  INSPECTION_KINDS,
} from "@shared/schema";
import type { AuthenticatedRequest } from "./types/request";
import { getOrganizationId, getUserId } from "./types/request";
import { isAuthenticated } from "./auth";
import { getOrCreateOrg } from "./middleware/getOrCreateOrg";
import { createUploadMiddleware, detectMimeFromBuffer, validateFileMiddleware } from "./middleware/fileUploadSecurity";
import { Errors, sendError } from "./utils/errors";
import { logger } from "./utils/logger";
import { signedOrgObjectUrl } from "./services/documentStore";
import { persistPhotoBytes, photoStorageAvailable, PHOTO_STORAGE_UNAVAILABLE_MESSAGE } from "./services/photoStorage";
import { startDepositClock } from "./services/rental/depositClock";
import { leaseLabels } from "./services/rental/leaseDirectory";
import { isIsoDate } from "@shared/rental/leaseTransitions";
import { clock as appClock } from "./utils/clock";
import { orgToday } from "./utils/orgToday";
import { routeParam } from "./utils/routeParams";

const checklistItemSchema = z.object({
  area: z.string().trim().min(1).max(120),
  condition: z.enum(["excellent", "good", "fair", "damaged"]),
  notes: z.string().max(2000).optional(),
});

/**
 * What a person fills in. Photos arrive through their own upload route, and the
 * tenant is read from the lease, so neither is accepted here.
 */
const inspectionFields = {
  kind: z.enum(INSPECTION_KINDS),
  inspectionDate: z.string().refine(isIsoDate, "Use a real date written YYYY-MM-DD."),
  conductedBy: z.string().trim().max(200).nullish(),
  checklist: z.array(checklistItemSchema).max(100),
  notes: z.string().max(10_000).nullish(),
};
const createSchema = z.object({
  ...inspectionFields,
  checklist: inspectionFields.checklist.default([]),
  leaseId: z.string().uuid().optional(),
}).strict();
/** No defaults: a field that was not sent is left as it is. */
const updateSchema = z.object({
  kind: inspectionFields.kind.optional(),
  inspectionDate: inspectionFields.inspectionDate.optional(),
  conductedBy: inspectionFields.conductedBy,
  checklist: inspectionFields.checklist.optional(),
  notes: inspectionFields.notes,
}).strict();

const MAX_PHOTOS = 200;
const photoUpload = createUploadMiddleware({ maxSizeMB: 10, maxFiles: 10, allowedTypes: ["image"] });
const validatePhotos = validateFileMiddleware(["image"]);
const PHOTO_EXTENSION: Record<string, string> = {
  "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp", "image/gif": "gif", "image/bmp": "bmp",
};

type InspectionRow = typeof moveInspections.$inferSelect;

const findInspection = async (orgId: number, id: string): Promise<InspectionRow | undefined> =>
  (await db.select().from(moveInspections)
    .where(and(eq(moveInspections.id, id), eq(moveInspections.organizationId, orgId))))[0];

/** An inspection as the page shows it: the place named, each photo behind a short-lived link. */
async function inspectionView(orgId: number, row: InspectionRow) {
  const [labels, [property], photos] = await Promise.all([
    row.leaseId ? leaseLabels(orgId, [row.leaseId]) : new Map<string, string>(),
    db.select({ address: properties.address, apn: properties.apn }).from(properties)
      .where(and(eq(properties.id, row.propertyId), eq(properties.organizationId, orgId))),
    Promise.all(row.photos.map(async (p) => ({
      area: p.area ?? null,
      timestamp: p.timestamp ?? null,
      // Null: the picture can't be opened, which the page says.
      imageUrl: photoStorageAvailable() ? await signedOrgObjectUrl(orgId, p.url).catch(() => null) : null,
    }))),
  ]);
  return {
    ...row,
    photos,
    label: (row.leaseId ? labels.get(row.leaseId) : undefined) ?? property?.address ?? property?.apn ?? null,
    photoStorageAvailable: photoStorageAvailable(),
  };
}

/** The refusal for a date that has not come yet, on the organization's own calendar. */
async function futureDateRefusal(orgId: number, inspectionDate: string | undefined): Promise<string | null> {
  if (!inspectionDate) return null;
  const today = (await orgToday(orgId)).toISOString().slice(0, 10);
  return inspectionDate > today ? "That date hasn't come yet. Record the inspection on the day it happens." : null;
}

/** A move-out walk-through can move the deposit deadline. What was recorded is kept either way. */
async function restateDepositClock(orgId: number, leaseId: string | null, userId: string): Promise<void> {
  if (!leaseId) return;
  try {
    await startDepositClock({ organizationId: orgId, leaseId, trigger: "move_out_inspection", userId });
  } catch (err) {
    logger.error("[BH-4] inspection saved but the deposit deadline was not restated", err instanceof Error ? err : undefined);
  }
}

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
      const rows = await db.select({
        id: moveInspections.id,
        leaseId: moveInspections.leaseId,
        kind: moveInspections.kind,
        inspectionDate: moveInspections.inspectionDate,
        checklist: moveInspections.checklist,
        photoCount: moveInspections.photoCount,
      }).from(moveInspections)
        .where(and(eq(moveInspections.propertyId, propId), eq(moveInspections.organizationId, orgId)))
        .orderBy(desc(moveInspections.inspectionDate), desc(moveInspections.createdAt));
      return res.json({
        inspections: rows.map(({ checklist, ...r }) => ({
          ...r,
          areas: checklist.length,
          damaged: checklist.filter((c) => c.condition === "damaged").length,
        })),
      });
    } catch (err) {
      return Errors.internal(res, err);
    }
  });

  app.get("/api/inspections/:id", isAuthenticated, getOrCreateOrg, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const orgId = getOrganizationId(req);
      const row = await findInspection(orgId, routeParam(req.params.id));
      if (!row) return Errors.notFound(res, "Inspection");
      return res.json({ inspection: await inspectionView(orgId, row) });
    } catch (err) {
      return Errors.internal(res, err);
    }
  });

  app.post("/api/properties/:id/inspections", isAuthenticated, getOrCreateOrg, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const orgId = getOrganizationId(req);
      const userId = getUserId(req);
      const propId = parseInt(routeParam(req.params.id), 10);
      const parsed = createSchema.safeParse(req.body);
      if (!parsed.success) return Errors.validationFailed(res, parsed.error.issues);
      const { leaseId, conductedBy, notes, ...fields } = parsed.data;

      const [prop] = await db.select({ id: properties.id }).from(properties)
        .where(and(eq(properties.id, propId), eq(properties.organizationId, orgId)));
      if (!prop) return Errors.notFound(res, "Property");
      const refusal = await futureDateRefusal(orgId, fields.inspectionDate);
      if (refusal) return Errors.unprocessable(res, refusal, { code: "INSPECTION_DATE_IN_FUTURE" });

      let tenantId: string | null = null;
      if (leaseId) {
        const [lease] = await db.select({ id: rentalLeases.id }).from(rentalLeases)
          .where(and(eq(rentalLeases.id, leaseId), eq(rentalLeases.propertyId, propId), eq(rentalLeases.organizationId, orgId)));
        if (!lease) return Errors.notFound(res, "Lease");
        // Named on the record, so it is in that tenant's own data export.
        const [link] = await db.select({ tenantId: leaseTenants.tenantId }).from(leaseTenants)
          .where(and(eq(leaseTenants.leaseId, leaseId), eq(leaseTenants.organizationId, orgId)))
          .orderBy(desc(leaseTenants.isPrimary), asc(leaseTenants.createdAt)).limit(1);
        tenantId = link?.tenantId ?? null;
      }

      const [created] = await db.insert(moveInspections).values({
        ...fields,
        organizationId: orgId,
        propertyId: propId,
        leaseId: leaseId ?? null,
        tenantId,
        conductedBy: conductedBy || null,
        notes: notes || null,
      }).returning();
      if (created.kind === "move_out") await restateDepositClock(orgId, created.leaseId, userId);

      logger.info("[BH-4] inspection created", { orgId, userId, inspectionId: created.id, kind: created.kind });
      return res.status(201).json({ inspection: await inspectionView(orgId, created) });
    } catch (err) {
      return Errors.internal(res, err);
    }
  });

  app.patch("/api/inspections/:id", isAuthenticated, getOrCreateOrg, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const orgId = getOrganizationId(req);
      const parsed = updateSchema.safeParse(req.body);
      if (!parsed.success) return Errors.validationFailed(res, parsed.error.issues);
      const before = await findInspection(orgId, routeParam(req.params.id));
      if (!before) return Errors.notFound(res, "Inspection");
      const refusal = await futureDateRefusal(orgId, parsed.data.inspectionDate);
      if (refusal) return Errors.unprocessable(res, refusal, { code: "INSPECTION_DATE_IN_FUTURE" });

      const [updated] = await db.update(moveInspections)
        .set({
          ...parsed.data,
          // What was signed is no longer what this says, so the signed marks go.
          tenantSignedAt: null,
          landlordSignedAt: null,
          updatedAt: appClock.now(),
        })
        .where(and(eq(moveInspections.id, before.id), eq(moveInspections.organizationId, orgId)))
        .returning();
      if (!updated) return Errors.notFound(res, "Inspection");
      if (before.kind === "move_out" || updated.kind === "move_out") {
        await restateDepositClock(orgId, updated.leaseId, getUserId(req));
      }
      return res.json({ inspection: await inspectionView(orgId, updated) });
    } catch (err) {
      return Errors.internal(res, err);
    }
  });

  // Multipart, field "photos" (up to 10), with an optional "area" for the batch.
  app.post(
    "/api/inspections/:id/photos",
    isAuthenticated,
    getOrCreateOrg,
    photoUpload.array("photos"),
    validatePhotos,
    async (req: AuthenticatedRequest, res: Response) => {
      try {
        const orgId = getOrganizationId(req);
        const insp = await findInspection(orgId, routeParam(req.params.id));
        if (!insp) return Errors.notFound(res, "Inspection");
        if (!photoStorageAvailable()) return Errors.serviceUnavailable(res, PHOTO_STORAGE_UNAVAILABLE_MESSAGE);
        const files: Express.Multer.File[] = Array.isArray(req.files) ? req.files : [];
        if (files.length === 0) return Errors.badRequest(res, "No photos were sent. Pick at least one and try again.");
        if (insp.photos.length + files.length > MAX_PHOTOS) {
          return Errors.unprocessable(res, `An inspection holds up to ${MAX_PHOTOS} photos.`, { code: "TOO_MANY_PHOTOS" });
        }
        const area = typeof req.body?.area === "string" ? req.body.area.trim().slice(0, 120) : "";

        // The picture is stored before the record names it, so the record never
        // points at one that was not kept.
        const kept: InspectionRow["photos"] = [];
        let failed: unknown = null;
        for (const file of files) {
          try {
            // The type read from the bytes, not the one the upload claims.
            const type = detectMimeFromBuffer(file.buffer)?.mime ?? "application/octet-stream";
            const key = `inspections/${insp.id}/${randomUUID()}.${PHOTO_EXTENSION[type] ?? "bin"}`;
            const url = await persistPhotoBytes(orgId, key, file.buffer, type);
            kept.push({ url, timestamp: appClock.now().toISOString(), ...(area ? { area } : {}) });
          } catch (err) {
            failed = err;
            break;
          }
        }
        if (kept.length === 0) throw failed;

        // Locked: two uploads at once would each write back a list without the other's.
        const updated = await db.transaction(async (tx) => {
          const [row] = await tx.select({ photos: moveInspections.photos }).from(moveInspections)
            .where(and(eq(moveInspections.id, insp.id), eq(moveInspections.organizationId, orgId))).for("update");
          if (!row) return undefined;
          const photos = [...row.photos, ...kept];
          const [next] = await tx.update(moveInspections)
            .set({ photos, photoCount: photos.length, updatedAt: appClock.now() })
            .where(and(eq(moveInspections.id, insp.id), eq(moveInspections.organizationId, orgId)))
            .returning();
          return next;
        });
        if (!updated) return Errors.notFound(res, "Inspection");
        if (failed) {
          logger.error("[BH-4] inspection photos stored in part", failed instanceof Error ? failed : undefined);
          return sendError(res, 503, "partial_upload",
            `${kept.length} of ${files.length} photos were saved. Add the last ${files.length - kept.length} again.`,
            { savedCount: kept.length });
        }
        return res.json({ inspection: await inspectionView(orgId, updated) });
      } catch (err) {
        return Errors.internal(res, err);
      }
    },
  );

  app.post("/api/inspections/:id/sign-tenant", isAuthenticated, getOrCreateOrg, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const orgId = getOrganizationId(req);
      const [updated] = await db.update(moveInspections)
        .set({ tenantSignedAt: appClock.now(), updatedAt: appClock.now() })
        .where(and(eq(moveInspections.id, routeParam(req.params.id)), eq(moveInspections.organizationId, orgId)))
        .returning();
      if (!updated) return Errors.notFound(res, "Inspection");
      return res.json({ inspection: await inspectionView(orgId, updated) });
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
      return res.json({ inspection: await inspectionView(orgId, updated) });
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
      if (!deposit) {
        return Errors.unprocessable(
          res,
          "No deposit record is open on this lease yet. End the lease on the Leases page first: that opens one from the deposit on the lease.",
          { code: "DEPOSIT_NOT_OPEN" },
        );
      }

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
      // clock is set here, from the earlier of the inspection and the lease's end.
      //
      // Awaited, not fire-and-forget: the response reports the deadline, and a
      // deadline the caller is told about must actually be persisted. Where the
      // jurisdiction has no encoded rule the deadline stays NULL and
      // `unknownReason` carries the sentence to render — never a guessed 30 days.
      const clock = await startDepositClock({
        organizationId: orgId,
        leaseId: insp.leaseId,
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
