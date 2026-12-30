import { Router, type Request, type Response } from 'express';
import { storage, db } from './storage';
import { fieldScoutVisits, fieldScoutPhotos, leads, properties } from '@shared/schema';
import { eq, and, desc, inArray } from 'drizzle-orm';
import { logger } from "./utils/logger";
import { Errors, sendError } from "./utils/errors";
import { createUploadMiddleware, validateFileMiddleware } from "./middleware/fileUploadSecurity";
// Phase 8 Mo 12 — Yara §1: EXIF strip + SHA-256 hash + resize variants.
import { processUploadedImage } from "./services/imagePipeline";
import { persistPhotoBytes, photoStorageAvailable, PHOTO_STORAGE_UNAVAILABLE_MESSAGE } from "./services/photoStorage";
import { signedOrgObjectUrl } from "./services/documentStore";
import { isTranscriptionConfigured, transcribeAudio } from "./services/audioTranscription";
import { createHash } from "node:crypto";
import { clock } from "./utils/clock";
import { assignedLeadScopeForRequest } from "./utils/assignedLeadScope";
import { leadIdsInScope, liveLeadExists } from "./storage/leadScope";
import { getOrganizationId, type AuthenticatedRequest } from "./types/request";
import { routeParam } from "./utils/routeParams";

const fieldScoutRouter = Router();

/**
 * Visit duration in whole minutes, derived from the existing started_at /
 * completed_at timestamps (no dedicated duration column needed). Returns null
 * when either timestamp is missing or the interval is non-positive.
 */
export function visitDurationMinutes(
  startedAt: Date | string | null | undefined,
  completedAt: Date | string | null | undefined,
): number | null {
  if (!startedAt || !completedAt) return null;
  const start = new Date(startedAt).getTime();
  const end = new Date(completedAt).getTime();
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) return null;
  return Math.round((end - start) / 60000);
}

// ============================================================
// HELPERS
// ============================================================


function getUser(req: Request) {
  return req.user;
}

// Secure multer for voice memos (single audio file, up to 25MB for Whisper)
const voiceUpload = createUploadMiddleware({ maxSizeMB: 25 });

// Secure multer for photo uploads (up to 10 files, 10MB each)
const photoUpload = createUploadMiddleware({ maxSizeMB: 10, maxFiles: 10, allowedTypes: ["image"] });
const validatePhotos = validateFileMiddleware(["image"]);

// ============================================================
// GET /parcel-lookup — Reverse geocode GPS to parcel data
// ============================================================

fieldScoutRouter.get('/properties/parcel-lookup', async (req: Request, res: Response) => {
  try {
    const { lat, lng } = req.query;

    if (!lat || !lng) {
      return Errors.badRequest(res, 'lat and lng query parameters are required');
    }

    const latitude = parseFloat(lat as string);
    const longitude = parseFloat(lng as string);

    if (isNaN(latitude) || isNaN(longitude)) {
      return Errors.badRequest(res, 'lat and lng must be valid numbers');
    }

    // Real point lookup only — the parcel service's layer order: the org's own
    // Regrid key first if it has one, otherwise free statewide/county GIS then
    // the platform Regrid licence (server/services/parcel.ts). House rule:
    // NEVER fabricate parcel facts. When nothing resolves, say so honestly —
    // the client renders "No parcel found at this location" and the scout
    // enters details manually.
    const { lookupParcelByCoordinates } = await import('./services/parcel');
    const result = await lookupParcelByCoordinates(latitude, longitude, { organizationId: req.organization?.id });

    if (!result.found || !result.parcel) {
      return res.json({
        found: false,
        apn: null,
        reason: result.error ?? 'No parcel found at these coordinates',
      });
    }

    const d = result.parcel.data;
    const toNum = (v: number | string | undefined): number | undefined => {
      const n = typeof v === 'string' ? parseFloat(v) : v;
      return Number.isFinite(n as number) ? (n as number) : undefined;
    };

    res.json({
      found: true,
      source: result.source,
      apn: result.parcel.apn,
      ownerName: d.owner && d.owner !== 'Unknown' ? d.owner : undefined,
      county: d.county,
      state: d.state,
      acreage: d.acres,
      assessedValue: toNum(d.assessedValue),
      lastSalePrice: toNum(d.lastSalePrice),
      lastSaleDate: d.lastSaleDate,
      latitude: result.parcel.centroid?.lat ?? latitude,
      longitude: result.parcel.centroid?.lng ?? longitude,
    });
  } catch (err) {
    logger.error('[field-scout] parcel-lookup error', err);
    return Errors.internal(res, err);
  }
});

// ============================================================
// POST /voice/transcribe — Transcribe voice memo audio
// ============================================================

fieldScoutRouter.post('/voice/transcribe', voiceUpload.single('audio'), async (req: Request, res: Response) => {
  try {
    const file = req.file;
    if (!file) {
      return Errors.badRequest(res, 'No audio file provided. Upload as multipart field "audio".');
    }

    if (isTranscriptionConfigured()) {
      try {
        const result = await transcribeAudio({
          data: file.buffer,
          filename: file.originalname || 'audio.webm',
          mimeType: file.mimetype || 'audio/webm',
        });
        // No confidence figure: the provider does not give one.
        return res.json({ text: result.text, duration: result.duration ?? null });
      } catch (whisperErr) {
        logger.error('[field-scout] transcription failed', whisperErr);
      }
    }

    // No transcript (no key, or Whisper failed). This answered 200 "pending"
    // — but nothing kept the audio or queued a retry, so it would never
    // arrive (DEFECT-0164). Say what happened instead.
    return Errors.serviceUnavailable(
      res,
      "Transcription isn't available right now, and the recording was not kept. Keep it on your device and try again later.",
    );
  } catch (err) {
    logger.error('[field-scout] transcribe error', err);
    return Errors.internal(res, err);
  }
});

// ============================================================
// GET /leads/:id/photos — The photos on a lead
// ============================================================

fieldScoutRouter.get('/leads/:id/photos', async (req: AuthenticatedRequest, res: Response) => {
  try {
    const organizationId = getOrganizationId(req);
    const leadId = Number(routeParam(req.params.id));
    if (!Number.isSafeInteger(leadId) || leadId <= 0) return Errors.badRequest(res, 'Invalid lead ID');
    if (!(await liveLeadExists(organizationId, leadId))) return Errors.notFound(res, 'Lead');

    const storageAvailable = photoStorageAvailable();
    const rows = await storage.getFieldScoutPhotosByLead(organizationId, leadId);
    const photos = await Promise.all(rows.map(async (row) => ({
      id: row.id,
      caption: row.caption,
      createdAt: row.createdAt,
      // Signed for a short time, and only for bytes inside this org's own
      // prefix. Null when there is no file to show.
      imageUrl: storageAvailable && row.url.startsWith("s3://")
        ? await signedOrgObjectUrl(organizationId, row.url).catch(() => null)
        : null,
    })));
    return res.json({ photos });
  } catch (err) {
    return Errors.internal(res, err);
  }
});

// ============================================================
// POST /leads/:id/photos — Upload geotagged photos to a lead
// ============================================================

fieldScoutRouter.post('/leads/:id/photos', photoUpload.array('photos'), validatePhotos, async (req: Request, res: Response) => {
  try {
    const org = req.organization;
    const leadId = parseInt(routeParam(req.params.id));

    if (isNaN(leadId)) {
      return Errors.badRequest(res, 'Invalid lead ID');
    }

    // Verify lead belongs to org
    const lead = await storage.getLead(org.id, leadId);
    if (!lead) {
      return Errors.notFound(res, 'Lead');
    }

    // multer's `.array()` yields an array, but the Request type unions it with
    // the field-map form { field: File[] } — narrow explicitly so a tampered
    // shape can't be indexed as an array (type confusion).
    const files: Express.Multer.File[] = Array.isArray(req.files) ? req.files : [];
    if (files.length === 0) {
      return Errors.badRequest(res, 'No photo files provided. Upload as multipart field "photos".');
    }

    // Refuse BEFORE writing a row (DEFECT-0164). With no blob store the
    // processed variants were dropped, the row pointed at /uploads/... that
    // nothing serves, and DriveMode said "Saved to the lead." — and the hash
    // dedup below would then have blocked re-uploading the same image once
    // storage existed.
    if (!photoStorageAvailable()) {
      return Errors.serviceUnavailable(res, PHOTO_STORAGE_UNAVAILABLE_MESSAGE);
    }

    // Parse optional metadata from body (JSON array matching files by index).
    // Multipart fields arrive as string OR string[] when repeated — accept
    // only a single JSON string that parses to an array, else ignore.
    let photoMeta: unknown[] = [];
    if (typeof req.body.metadata === 'string') {
      try {
        const parsed = JSON.parse(req.body.metadata);
        if (Array.isArray(parsed)) photoMeta = parsed;
      } catch {
        // ignore parse errors; metadata is optional
      }
    }

    const metaOf = (i: number): Record<string, unknown> => {
      const rawMeta = photoMeta[i];
      return rawMeta && typeof rawMeta === 'object' && !Array.isArray(rawMeta)
        ? (rawMeta as Record<string, unknown>)
        : {};
    };

    // The visit each photo belongs to, settled BEFORE any byte is stored
    // (data audit D-2). A DriveMode photo is taken outside a logged visit and
    // has none: that is recorded as no visit, never as visit 0, which is not
    // a visit at all (it failed the visit foreign key, so every DriveMode
    // upload returned 500 on a database with that key). A visit the client
    // does name must be one of this org's visits, for this lead.
    const visitIds: Array<number | null> = [];
    for (let i = 0; i < files.length; i++) {
      const raw = metaOf(i).visitId;
      if (raw === undefined || raw === null || raw === '') {
        visitIds.push(null);
        continue;
      }
      const id = typeof raw === 'number' ? raw : /^[0-9]+$/.test(String(raw)) ? Number(raw) : NaN;
      if (!Number.isSafeInteger(id) || id <= 0) {
        return Errors.badRequest(res, `Photo ${i + 1}: visitId must be the id of a logged visit, or left out`);
      }
      const visit = await storage.getFieldScoutVisit(id);
      if (!visit || visit.organizationId !== org.id) {
        return Errors.notFound(res, 'Visit');
      }
      if (visit.leadId != null && visit.leadId !== leadId) {
        return Errors.badRequest(res, `Photo ${i + 1}: visit ${id} was logged for a different lead`);
      }
      visitIds.push(id);
    }

    const results = [];
    const dedupedHashes: string[] = [];

    for (let i = 0; i < files.length; i++) {
      const file = files[i];
      const meta = metaOf(i);

      // Phase 8 Mo 12 — Yara §1: EXIF strip + SHA-256 + resize.
      // The validateFileMiddleware above already ran a JPEG-only marker
      // walker for defense-in-depth; re-running through sharp here gives
      // us non-JPEG support, baked-in orientation, the dedup hash, and
      // the resize variants in one pass.
      let processed: Awaited<ReturnType<typeof processUploadedImage>> | null = null;
      try {
        processed = await processUploadedImage(file.buffer, file.mimetype || "image/jpeg");
      } catch (err) {
        logger.warn(`[field-scout] image pipeline failed for ${file.originalname}; storing raw`, {
          metadata: { error: (err as Error).message },
        });
      }

      const imageHash = processed?.hash ?? null;

      // Reverse-image dedup — if this org has uploaded the exact same image
      // before, return the existing record's URLs instead of re-storing. A
      // copy on ANOTHER lead shares its stored file and gets a record of its
      // own: answering with the other lead's record said "saved to the lead"
      // about a photo this lead did not have.
      let ref: string | null = null;
      if (imageHash) {
        const existing = await storage.findFieldScoutPhotoByHash(org.id, imageHash, leadId);
        // Only a record whose bytes are actually in the store counts as a
        // duplicate. A pre-storage row pointing at /uploads/… holds no image,
        // and deduping against it made that photo un-uploadable forever.
        if (existing && existing.url.startsWith("s3://")) {
          if (existing.leadId === leadId) {
            dedupedHashes.push(imageHash);
            results.push(existing);
            continue;
          }
          ref = existing.url;
        }
      }

      // The stripped original is stored; resized variants are not stored
      // separately yet, so the client uses the original. The object key is
      // the content hash — never the client filename, which every iOS
      // camera capture shares ("image.jpg"), so two different photos would
      // overwrite each other and every earlier row would show the newest.
      // When the pipeline could not hash (and strip) the image, the raw
      // bytes are hashed here; they keep their EXIF, in the org's private
      // namespace, beside a row that records the same coordinates.
      const bytes = processed?.stripped ?? file.buffer;
      const objectKey = imageHash ?? createHash("sha256").update(bytes).digest("hex");

      // The bytes are written BEFORE the row that points at them
      // (DEFECT-0164). The write throws when storage isn't configured, so
      // the refusal above can never be bypassed into a row for a URL that
      // nothing serves.
      try {
        ref ??= await persistPhotoBytes(org.id, `field-scout/${objectKey}`, bytes, file.mimetype ?? undefined);
      } catch (err) {
        if (results.length === 0) throw err;
        // Earlier photos in this batch ARE saved. Say exactly which, so a
        // retry re-sends only the rest instead of duplicating the kept ones.
        logger.error("[field-scout] photo store failed mid-batch", err as Error, {
          metadata: { saved: results.length, of: files.length },
        });
        return sendError(
          res,
          503,
          "partial_upload",
          `${results.length} of ${files.length} photos were saved. ${file.originalname || "The next photo"} and any after it were not — upload those again.`,
          { photos: results, deduped: dedupedHashes, savedCount: results.length },
        );
      }

      // The row records the store reference (founder ruling #1). The resized
      // variants are not stored separately, so their URLs are null rather
      // than /uploads/… paths nothing serves.
      const photoRecord = await storage.createFieldScoutPhoto({
        organizationId: org.id,
        visitId: visitIds[i],
        leadId,
        url: ref,
        caption: typeof meta.caption === "string" ? meta.caption : null,
        latitude: meta.latitude != null ? Number(meta.latitude) : null,
        longitude: meta.longitude != null ? Number(meta.longitude) : null,
        imageHash,
        thumbnailUrl: null,
        cardUrl: null,
        fullUrl: null,
        bytes: processed?.stripped.length ?? file.size,
        mime: file.mimetype ?? null,
      });

      results.push(photoRecord);
    }

    res.json({ photos: results, deduped: dedupedHashes });
  } catch (err) {
    logger.error('[field-scout] photo upload error', err);
    return Errors.internal(res, err);
  }
});

// ============================================================
// POST /field-scout/visits — Log a property visit
// ============================================================

fieldScoutRouter.post('/field-scout/visits', async (req: Request, res: Response) => {
  try {
    const user = getUser(req);
    if (!user) {
      return Errors.unauthorized(res);
    }

    const org = req.organization;
    const { leadId, propertyId, latitude, longitude, notes, photos } = req.body;

    if (!leadId || latitude == null || longitude == null) {
      return Errors.badRequest(res, 'leadId, latitude, and longitude are required');
    }

    // Photo POINTERS in the body are refused whatever the storage state
    // (DEFECT-0164, audit of the S3 store 2026-09-29). This route never saw
    // the bytes, so a pointer here would record a photo that may not exist —
    // and a client-chosen s3:// url plus imageHash would make a later REAL
    // upload of that image dedupe to a row with nothing behind it. Photos
    // arrive only through POST /leads/:id/photos, which stores the bytes
    // first and records the reference itself.
    if (Array.isArray(photos) && photos.length > 0) {
      return Errors.badRequest(
        res,
        "Photos are uploaded with the photo upload, not attached here. Log the visit without them, then upload the photos to the lead.",
        { reason: "photo_pointers_not_accepted" },
      );
    }

    const visit = await storage.createFieldScoutVisit({
      organizationId: org.id,
      visitorId: user.id,
      leadId: parseInt(leadId),
      propertyId: propertyId ? parseInt(propertyId) : null,
      latitude: latitude != null ? Number(latitude) : null,
      longitude: longitude != null ? Number(longitude) : null,
      notes: notes || null,
    });

    res.status(201).json(visit);
  } catch (err) {
    logger.error('[field-scout] create visit error', err);
    return Errors.internal(res, err);
  }
});

// ============================================================
// GET /field-scout/visits — List visits for current user
// ============================================================

fieldScoutRouter.get('/field-scout/visits', async (req: Request, res: Response) => {
  try {
    const user = getUser(req);
    if (!user) {
      return Errors.unauthorized(res);
    }

    const limit = Math.min(parseInt(req.query.limit as string) || 50, 200);
    const offset = parseInt(req.query.offset as string) || 0;

    const [visits, total] = await Promise.all([
      storage.getFieldScoutVisits(user.id, limit, offset),
      storage.countFieldScoutVisits(user.id),
    ]);

    // Enrich visits with lead info
    const enriched = await Promise.all(visits.map(async (visit) => {
      let lead = null;
      let property = null;

      try {
        const org = req.organization;
        // The visit is theirs; the lead may since have been assigned to someone else.
        if (visit.leadId != null && (await leadIdsInScope(org.id, await assignedLeadScopeForRequest(req as AuthenticatedRequest), [visit.leadId])).has(visit.leadId)) {
          lead = await storage.getLead(org.id, visit.leadId);
        }
        if (visit.propertyId) {
          property = await storage.getProperty(org.id, visit.propertyId);
        }
      } catch {
        // org may not be available; skip enrichment
      }

      const rawPhotos = await storage.getFieldScoutPhotosByVisit(visit.id);
      // A stored photo's url is an s3:// reference; the browser gets a
      // short-lived signed URL for it, signed for this org only (ruling #1).
      const org = req.organization;
      const photos = await Promise.all(
        rawPhotos.map(async (p) => ({
          ...p,
          imageUrl:
            org && photoStorageAvailable() && p.url.startsWith("s3://")
              ? await signedOrgObjectUrl(org.id, p.url).catch(() => null)
              : null,
        })),
      );

      return {
        ...visit,
        lead: lead ? { id: lead.id, name: lead.firstName ? `${lead.firstName} ${lead.lastName || ''}`.trim() : lead.email, status: lead.status } : null,
        property: property ? { id: property.id, address: (property as any).address, county: (property as any).county } : null,
        photos,
      };
    }));

    res.json({
      visits: enriched,
      total,
      limit,
      offset,
    });
  } catch (err) {
    logger.error('[field-scout] list visits error', err);
    return Errors.internal(res, err);
  }
});

// ============================================================
// POST /field-scout/reports — Generate a scout report
// ============================================================

fieldScoutRouter.post('/field-scout/reports', async (req: Request, res: Response) => {
  try {
    const user = getUser(req);
    if (!user) {
      return Errors.unauthorized(res);
    }

    const { visitIds, format } = req.body;

    if (!Array.isArray(visitIds) || visitIds.length === 0) {
      return Errors.badRequest(res, 'visitIds must be a non-empty array');
    }

    if (!format || !['pdf', 'csv'].includes(format)) {
      return Errors.badRequest(res, 'format must be "pdf" or "csv"');
    }

    // Fetch all visits
    // 2026-06-10 (T0-2 sweep): only export this org's visits — a foreign
    // visitId is silently skipped (router is mounted behind getOrCreateOrg).
    const org = req.organization;
    const visits = [];
    for (const vid of visitIds) {
      const visit = await storage.getFieldScoutVisit(parseInt(vid));
      if (visit && visit.organizationId === org.id) {
        const photos = await storage.getFieldScoutPhotosByVisit(visit.id);
        visits.push({ ...visit, photos });
      }
    }

    if (visits.length === 0) {
      return Errors.notFound(res, 'Visits');
    }

    if (format === 'csv') {
      // Generate CSV report
      const headers = ['Visit ID', 'Lead ID', 'Property ID', 'Latitude', 'Longitude', 'Duration (min)', 'Notes', 'Photos Count', 'Date'];
      const rows = visits.map(v => [
        v.id,
        v.leadId,
        v.propertyId || '',
        v.latitude,
        v.longitude,
        // Duration (minutes) derived from started_at/completed_at.
        visitDurationMinutes(v.startedAt, v.completedAt) ?? '',
        `"${(v.notes || '').replace(/"/g, '""')}"`,
        v.photos.length,
        v.createdAt ? new Date(v.createdAt).toISOString() : '',
      ]);

      const csvContent = [headers.join(','), ...rows.map(r => r.join(','))].join('\n');

      res.setHeader('Content-Type', 'text/csv');
      res.setHeader('Content-Disposition', 'attachment; filename="field-scout-report.csv"');
      return res.send(csvContent);
    }

    // Generate PDF report using jsPDF
    const { jsPDF } = await import('jspdf');
    const doc = new jsPDF();
    let y = 20;
    const lineHeight = 7;
    const margin = 20;

    // Header
    doc.setFontSize(20);
    doc.setFont('helvetica', 'bold');
    doc.text('Field Scout Report', margin, y);
    y += lineHeight * 2;

    doc.setFontSize(10);
    doc.setFont('helvetica', 'normal');
    doc.text(`Generated: ${clock.now().toLocaleString()}`, margin, y);
    y += lineHeight;
    doc.text(`Total Visits: ${visits.length}`, margin, y);
    y += lineHeight * 2;

    // Visit details
    for (const visit of visits) {
      // Check for page overflow
      if (y > 260) {
        doc.addPage();
        y = 20;
      }

      doc.setFontSize(12);
      doc.setFont('helvetica', 'bold');
      doc.text(`Visit #${visit.id}`, margin, y);
      y += lineHeight;

      doc.setFontSize(10);
      doc.setFont('helvetica', 'normal');
      doc.text(`Lead ID: ${visit.leadId}`, margin, y);
      y += lineHeight;
      if (visit.propertyId) {
        doc.text(`Property ID: ${visit.propertyId}`, margin, y);
        y += lineHeight;
      }
      doc.text(`Location: ${visit.latitude}, ${visit.longitude}`, margin, y);
      y += lineHeight;
      const durationMin = visitDurationMinutes(visit.startedAt, visit.completedAt);
      if (durationMin !== null) {
        doc.text(`Duration: ${durationMin} min`, margin, y);
        y += lineHeight;
      }
      doc.text(`Date: ${visit.createdAt ? new Date(visit.createdAt).toLocaleString() : 'N/A'}`, margin, y);
      y += lineHeight;

      if (visit.notes) {
        doc.text('Notes:', margin, y);
        y += lineHeight;
        // Wrap long notes
        const splitNotes = doc.splitTextToSize(visit.notes, 170);
        doc.text(splitNotes, margin + 5, y);
        y += lineHeight * Math.min(splitNotes.length, 5);
      }

      // TODO(tsc): field_scout_visits has no checklistResults column to render.

      doc.text(`Photos: ${visit.photos.length}`, margin, y);
      y += lineHeight;

      // Separator line
      doc.setDrawColor(200, 200, 200);
      doc.line(margin, y, 190, y);
      y += lineHeight;
    }

    const pdfBuffer = Buffer.from(doc.output('arraybuffer'));

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', 'attachment; filename="field-scout-report.pdf"');
    res.send(pdfBuffer);
  } catch (err) {
    logger.error('[field-scout] report generation error', err);
    return Errors.internal(res, err);
  }
});

export default fieldScoutRouter;
