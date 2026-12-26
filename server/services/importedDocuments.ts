/**
 * Documents brought in through the /import ZIP: what one import attached, the
 * ones on a lead, and taking an import back out.
 *
 * A property's imported file is a normal document (`uploaded_documents`, opened
 * from the property's Documents panel). `uploaded_documents` has no lead
 * parent, so a lead's imported file is its `document_imported` activity row,
 * whose metadata carries the stored reference; this file is what reads it back.
 *
 * Undo removes the records and leaves the bytes in the organization's own
 * storage prefix, where nothing links to them. They are erased with the
 * organization, like every other stored object.
 */
import { and, desc, eq, inArray, isNull, or, sql, type SQL } from "drizzle-orm";
import { db } from "../db";
import { activityEvents, activityLog, importJobs, leads, uploadedDocuments } from "@shared/schema";
import { detectMimeFromBuffer } from "../middleware/fileUploadSecurity";
import { clock } from "../utils/clock";
import { getOrgObject } from "./documentStore";
import { filterOutHeldIds } from "./legalHold";
import { documentDownloadPath } from "./objectDocuments";

export const DOCUMENT_IMPORTED = "document_imported";

export interface ImportedDocumentMeta {
  filename?: string;
  sizeBytes?: number;
  ref?: string;
  /** Before document storage existed, files went to the worker's disk (DEFECT-0143). */
  path?: string;
  /** Property files: the import that brought it in, and its `uploaded_documents` row. */
  jobId?: number;
  documentId?: string;
  /** Set when the import was undone. */
  removedAt?: string;
}

export const importedDocumentMeta = (row: { metadata: unknown }): ImportedDocumentMeta => (row.metadata ?? {}) as ImportedDocumentMeta;

/** Imported documents that have not been taken back out. */
export function liveImportedDocuments(organizationId: number, ...more: SQL[]): SQL | undefined {
  return and(
    eq(activityLog.organizationId, organizationId),
    eq(activityLog.action, DOCUMENT_IMPORTED),
    sql`(${activityLog.metadata} ->> 'removedAt') IS NULL`,
    ...more,
  );
}

export const mimeOf = (bytes: Buffer): string => detectMimeFromBuffer(bytes)?.mime ?? "application/octet-stream";

export interface LeadDocument {
  id: string;
  fileName: string;
  byteSize: number | null;
  createdAt: Date | null;
}

async function liveLeadExists(organizationId: number, leadId: number): Promise<boolean> {
  const [row] = await db
    .select({ id: leads.id })
    .from(leads)
    .where(and(eq(leads.id, leadId), eq(leads.organizationId, organizationId), isNull(leads.deletedAt)))
    .limit(1);
  return !!row;
}

/** The files imported onto this lead, newest first; null when the lead is not this organization's. */
export async function listLeadDocuments(organizationId: number, leadId: number): Promise<LeadDocument[] | null> {
  if (!(await liveLeadExists(organizationId, leadId))) return null;
  const rows = await db
    .select({ id: activityLog.id, metadata: activityLog.metadata, createdAt: activityLog.createdAt })
    .from(activityLog)
    .where(liveImportedDocuments(organizationId, eq(activityLog.entityType, "lead"), eq(activityLog.entityId, leadId), sql`${activityLog.metadata} ->> 'ref' IS NOT NULL`))
    .orderBy(desc(activityLog.id));
  return rows.map((r) => {
    const meta = importedDocumentMeta(r);
    return { id: String(r.id), fileName: meta.filename ?? "document", byteSize: meta.sizeBytes ?? null, createdAt: r.createdAt };
  });
}

/** One of those files' bytes, only if it hangs off this lead in this organization. */
export async function readLeadDocument(
  organizationId: number,
  leadId: number,
  documentId: number,
): Promise<{ fileName: string; contentType: string; bytes: Buffer } | null> {
  const [row] = (await liveLeadExists(organizationId, leadId))
    ? await db
        .select({ metadata: activityLog.metadata })
        .from(activityLog)
        .where(liveImportedDocuments(organizationId, eq(activityLog.entityType, "lead"), eq(activityLog.entityId, leadId), eq(activityLog.id, documentId)))
        .limit(1)
    : [];
  const meta = row ? importedDocumentMeta(row) : null;
  if (!meta?.ref) return null;
  const bytes = await getOrgObject(organizationId, meta.ref);
  return { fileName: meta.filename ?? "document", contentType: mimeOf(bytes), bytes };
}

export type UndoDocumentImport =
  | { ok: true; removed: number; keptOnHold: number }
  | { ok: false; reason: "not_found" | "not_documents" | "still_running" | "already_undone" };

/**
 * Take one documents import back out: its files leave the records they were
 * attached to, and nothing else does. A record under a legal hold keeps its
 * files, and the count says so.
 */
export async function undoDocumentImport(organizationId: number, jobId: number): Promise<UndoDocumentImport> {
  return db.transaction(async (tx) => {
    const [job] = await tx
      .select({ kind: importJobs.kind, status: importJobs.status, result: importJobs.result })
      .from(importJobs)
      .where(and(eq(importJobs.id, jobId), eq(importJobs.organizationId, organizationId)))
      .for("update");
    if (!job) return { ok: false, reason: "not_found" };
    if (job.kind !== "documents") return { ok: false, reason: "not_documents" };
    if (job.status === "queued" || job.status === "running") return { ok: false, reason: "still_running" };
    if ((job.result as { undoneAt?: string } | null)?.undoneAt) return { ok: false, reason: "already_undone" };

    // Files imported before `jobId` was recorded are known by their storage key.
    const rows = await tx
      .select({ id: activityLog.id, entityType: activityLog.entityType, entityId: activityLog.entityId, metadata: activityLog.metadata })
      .from(activityLog)
      .where(
        liveImportedDocuments(
          organizationId,
          or(sql`${activityLog.metadata} ->> 'jobId' = ${String(jobId)}`, sql`${activityLog.metadata} ->> 'ref' LIKE ${`%/imports/${jobId}/%`}`)!,
        ),
      );

    const free = new Set<string>();
    for (const type of ["lead", "property"] as const) {
      const ids = [...new Set(rows.filter((r) => r.entityType === type).map((r) => r.entityId))];
      for (const id of await filterOutHeldIds(organizationId, type, ids)) free.add(`${type}:${id}`);
    }
    const removing = rows.filter((r) => free.has(`${r.entityType}:${r.entityId}`));
    const now = clock.now().toISOString();

    const documents = removing.flatMap((r) => {
      const { documentId } = importedDocumentMeta(r);
      return documentId ? [{ documentId, link: documentDownloadPath("properties", r.entityId, documentId) }] : [];
    });
    if (documents.length > 0) {
      await tx
        .delete(uploadedDocuments)
        .where(and(eq(uploadedDocuments.organizationId, organizationId), inArray(uploadedDocuments.id, documents.map((d) => d.documentId))));
      // The timeline keeps its line, without the link to a file that is gone.
      await tx
        .update(activityEvents)
        .set({
          description: sql`${activityEvents.description} || ' (removed: the import was undone)'`,
          metadata: sql`${activityEvents.metadata} - 'documentUrl'`,
        })
        .where(
          and(
            eq(activityEvents.organizationId, organizationId),
            eq(activityEvents.eventType, "document_uploaded"),
            inArray(sql`${activityEvents.metadata} ->> 'documentUrl'`, documents.map((d) => d.link)),
          ),
        );
    }
    if (removing.length > 0) {
      await tx
        .update(activityLog)
        .set({ metadata: sql`${activityLog.metadata} || ${JSON.stringify({ removedAt: now })}::jsonb` })
        .where(and(eq(activityLog.organizationId, organizationId), inArray(activityLog.id, removing.map((r) => r.id))));
    }
    const keptOnHold = rows.length - removing.length;
    // A hold can be released later, so an undo that left files behind stays open to run again.
    await tx
      .update(importJobs)
      .set({
        result: sql`coalesce(${importJobs.result}, '{}'::jsonb) || ${JSON.stringify(keptOnHold === 0 ? { undoneAt: now, documentsRemoved: removing.length } : { documentsKeptOnHold: keptOnHold })}::jsonb`,
      })
      .where(and(eq(importJobs.id, jobId), eq(importJobs.organizationId, organizationId)));
    return { ok: true, removed: removing.length, keptOnHold };
  });
}
