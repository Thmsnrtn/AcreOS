/**
 * Phase 4 Week 15-16 — Migration In/Out Parity worker
 *
 * Magdalena §1 (import) + Tobiah §1 (export consolidation).
 *
 * Two job kinds backed by `import_jobs` / `export_jobs`:
 *
 *   IMPORT
 *     - kind=leads|properties|deals|notes  → CSV body, chunked at 500 rows
 *     - kind=communications                → CSV with leadEmail,channel,body,…
 *     - kind=documents                     → ZIP whose entries are matched to
 *                                            leads/properties by filename
 *
 *   EXPORT
 *     - kind=everything                    → single ZIP with leads.csv,
 *                                            properties.csv, deals.csv,
 *                                            communications.csv, notes.csv,
 *                                            audit-log.csv, attachments/,
 *                                            schema.json, README.md
 *
 * Workers run on a self-rescheduling tick driven by the existing scheduler.
 * Caps:
 *   - 50,000 rows per import (fail-fast above this)
 *   - 500 rows processed per chunk (yields between chunks)
 */

import { documentStoreConfigured, getOrgObject, putOrgObject } from "./documentStore";
import path from "node:path";
import os from "node:os";
import fs from "node:fs/promises";
import zlib from "node:zlib";
import { promisify } from "node:util";
import { eq, and, asc, gte, isNull, lt, sql, getTableColumns } from "drizzle-orm";

import { db } from "../db";
import { storage } from "../storage";
import { unscopedForPlatformOps } from "../utils/orgScopedDb";

// The import worker claims job rows from one queue shared by every
// organization (FOR UPDATE SKIP LOCKED) and settles the row it claimed by id.
// Those settling writes go through the sanctioned hatch, which says so.
const IMPORT_QUEUE_REASON =
  "import worker: settle the job row this worker claimed from the cross-organization queue";
import {
  importJobs,
  exportJobs,
  leads,
  properties,
  deals,
  conversations,
  messages,
  teamMembers,
  activityLog,
  payments,
  notePayments,
  documentAnalysis,
  propertyPhotos,
  uploadedDocuments,
  type ImportJob,
  type ExportJob,
} from "@shared/schema";
import { logger } from "../utils/logger";
import {
  parseCSV,
  importLeads,
  importProperties,
  importDeals,
  importNotesFromCSV,
  loansAlreadyHere,
  exportLeadsToCSV,
  exportPropertiesToCSV,
  exportDealsToCSV,
  exportNotesToCSV,
  importRowError,
  mergeSkipReasons,
  type ImportSkipReason,
  type LoansAlreadyHere,
} from "./importExport";
import { DOCUMENT_IMPORTED, importedDocumentMeta, liveImportedDocuments, mimeOf } from "./importedDocuments";
import { FULL_EXPORT_TABLES, packFullExportTables } from "./fullExportTables";
import { crc32, type PackedFile } from "./packedFile";
import { storeObjectDocument } from "./objectDocuments";
import { importOverPlanLimit, importPlanLimitMessage } from "./importPlanLimit";
import { exportAcquiredNotesToCSV } from "./notes/acquiredNotesExport";
import { tellTeamLeadsImported } from "./teamNotices";

import { DATA_IMPORT_JOB_MAX_ROWS } from "@shared/product-limits";
import { clock } from "../utils/clock";
import { liveProperty } from "../storage/liveBook";
import { decodeCsvText } from "@shared/csv/decodeCsvText";
import { resolveOrgTimeZone } from "../utils/orgTimeZone";
import { MessageRowError, readMessageRow } from "./imports/messageRow";
import { detectOptKeyword, processOptKeyword } from "./tcpaCompliance";
import { hasWrittenSmsConsent, leadHasOptedOut } from "./leadContactability";

const deflateRaw = promisify(zlib.deflateRaw);

// One definition, shared with Pax's product facts (shared/product-limits.ts).
export const MAX_IMPORT_ROWS = DATA_IMPORT_JOB_MAX_ROWS;
export const IMPORT_CHUNK_SIZE = 500;

/**
 * An upload over MAX_IMPORT_ROWS, refused before any job row is written.
 * A class, not a message: the route answers it by `instanceof` with its own
 * copy. Classifying by the text ("exceeds maximum") also admitted any driver
 * error that happens to say the same words — Postgres's "index row size …
 * exceeds maximum … for index …" among them — and echoed it to the client.
 */
export class ImportTooLargeError extends Error {
  constructor(readonly rows: number) {
    super(
      `CSV file exceeds maximum of ${MAX_IMPORT_ROWS.toLocaleString()} rows. ` +
        `Got ${rows.toLocaleString()}. Please split into smaller files.`,
    );
    this.name = "ImportTooLargeError";
  }
}


/** Where the pre-S3 importer wrote documents (DEFECT-0143). Read-only now. */
const LEGACY_IMPORT_DIR = path.join(os.tmpdir(), "acreos-migration-jobs");

async function readLegacyImportFile(p: string): Promise<Buffer> {
  const resolved = path.resolve(p);
  if (!resolved.startsWith(LEGACY_IMPORT_DIR + path.sep)) {
    throw new Error("legacy attachment path outside the import directory");
  }
  return fs.readFile(resolved);
}

function requireDocumentStorage(filename: string): void {
  if (!documentStoreConfigured()) {
    throw new Error(`Document storage isn't connected, so ${filename} was not kept`);
  }
}

/**
 * Keep an imported document's bytes (DEFECT-0143, founder ruling 2026-09-29
 * #1). This wrote each file to the worker's /tmp — gone on the next deploy and
 * invisible to other machines — and counted it imported. Now the bytes go to
 * the org's S3 namespace BEFORE the record; with storage not configured the
 * file is refused (counted as an error with this reason), never recorded as
 * kept.
 */
async function keepImportedDocument(
  organizationId: number,
  jobId: number,
  index: number,
  filename: string,
  bytes: Buffer,
): Promise<string> {
  requireDocumentStorage(filename);
  return putOrgObject(organizationId, `imports/${jobId}/${index}-${filename}`, bytes);
}

// ─── Tiny pure-JS ZIP writer/reader ──────────────────────────────────────────
// We can't add new deps mid-task, so we ship a minimal ZIP encoder that
// supports DEFLATE compression. Good enough for export archives that are
// dominated by CSV text — the format is the standard PKZIP format that
// any unzip tool understands.
//
// We only implement what we need:
//   - Local file headers + central directory + EOCD
//   - DEFLATE compression (zlib.deflateRaw)
//   - CRC32 (precomputed table)

/** A file whole, or one already compressed as it was written. */
type ZipEntry = { name: string } & ({ data: Buffer } | { packed: PackedFile });

export async function buildZipArchive(entries: ZipEntry[]): Promise<Buffer> {
  const localChunks: Buffer[] = [];
  const centralChunks: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, "utf8");
    const { deflated: compressed, size, crc } =
      "packed" in entry ? entry.packed : { deflated: await deflateRaw(entry.data), size: entry.data.length, crc: crc32(entry.data) };
    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0); // local file header signature
    localHeader.writeUInt16LE(20, 4); // version needed
    localHeader.writeUInt16LE(0x0800, 6); // bit flag — UTF-8 names
    localHeader.writeUInt16LE(8, 8); // compression = deflate
    localHeader.writeUInt16LE(0, 10); // mod time
    localHeader.writeUInt16LE(0, 12); // mod date
    localHeader.writeUInt32LE(crc, 14);
    localHeader.writeUInt32LE(compressed.length, 18);
    localHeader.writeUInt32LE(size, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28); // extra field length

    localChunks.push(localHeader, nameBuf, compressed);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0); // central dir signature
    central.writeUInt16LE(20, 4); // version made by
    central.writeUInt16LE(20, 6); // version needed
    central.writeUInt16LE(0x0800, 8); // bit flag
    central.writeUInt16LE(8, 10); // compression
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(size, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30); // extra
    central.writeUInt16LE(0, 32); // comment
    central.writeUInt16LE(0, 34); // disk
    central.writeUInt16LE(0, 36); // internal attrs
    central.writeUInt32LE(0, 38); // external attrs
    central.writeUInt32LE(offset, 42); // offset of local header

    centralChunks.push(central, nameBuf);

    offset += localHeader.length + nameBuf.length + compressed.length;
  }

  const centralStart = offset;
  const centralBuf = Buffer.concat(centralChunks);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(centralStart, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localChunks, centralBuf, eocd]);
}

/** A ZIP that can't be opened at all. Its message is ours, written for the customer. */
class ZipReadError extends Error {}

interface ReadZipEntry {
  name: string;
  data: Buffer;
  /** Why this one file couldn't be unpacked; the others still can. */
  problem?: string;
}

/** Everything one uploaded ZIP may unpack to. The upload itself is at most 100 MB. */
const MAX_UNPACKED_BYTES = 500 * 1024 * 1024;
const ZIP64 = 0xffffffff;

/**
 * Read a ZIP buffer and return its files.
 * Supports stored (compression=0) and deflated (compression=8).
 *
 * It goes by the directory at the END of the ZIP. A Mac, and anything else that
 * writes the ZIP as it goes, leaves the sizes in front of each file at zero.
 * Folders, and the hidden files a Mac adds, are not files anyone put in.
 */
export function readZipArchive(buf: Buffer, maxUnpacked = MAX_UNPACKED_BYTES): ReadZipEntry[] {
  const damaged = () => new ZipReadError("This ZIP is incomplete or damaged. Make it again and upload the new one");
  let end = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65_557); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      end = i;
      break;
    }
  }
  if (end < 0) throw damaged();
  const count = buf.readUInt16LE(end + 10);
  let p = buf.readUInt32LE(end + 16);
  if (count === 0xffff || p === ZIP64) throw new ZipReadError("This ZIP holds too many files to read at once. Split it and upload each part");

  const entries: ReadZipEntry[] = [];
  let left = maxUnpacked;
  for (let n = 0; n < count; n++) {
    if (p + 46 > buf.length || buf.readUInt32LE(p) !== 0x02014b50) throw damaged();
    const locked = (buf.readUInt16LE(p + 8) & 1) === 1;
    const compression = buf.readUInt16LE(p + 10);
    const crc = buf.readUInt32LE(p + 16);
    const compressedSize = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28);
    const local = buf.readUInt32LE(p + 42);
    const name = buf.subarray(p + 46, p + 46 + nameLen).toString("utf8");
    p += 46 + nameLen + buf.readUInt16LE(p + 30) + buf.readUInt16LE(p + 32);
    const base = path.posix.basename(name);
    if (name.endsWith("/") || name.startsWith("__MACOSX/") || base.startsWith("._") || base === ".DS_Store") continue;

    const skip = (problem: string) => entries.push({ name, data: Buffer.alloc(0), problem });
    if (locked) {
      skip(`${base} is locked with a password. Make the ZIP again without one`);
      continue;
    }
    if (compression !== 0 && compression !== 8) {
      skip(`${base} is packed in a way we can't read. Make the ZIP again with your computer's own Compress`);
      continue;
    }
    if (local + 30 > buf.length || buf.readUInt32LE(local) !== 0x04034b50) throw damaged();
    const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
    const packed = buf.subarray(start, start + compressedSize);
    let data: Buffer;
    try {
      data = compression === 0 ? packed : zlib.inflateRawSync(packed, { maxOutputLength: Math.max(1, left) });
    } catch (err) {
      if ((err as { code?: unknown }).code === "ERR_BUFFER_TOO_LARGE") throw new ZipReadError("This ZIP unpacks to more than we can take at once. Split it and upload each part");
      skip(`${base} is damaged in the ZIP, so it was not kept`);
      continue;
    }
    left -= data.length;
    if (left < 0) throw new ZipReadError("This ZIP unpacks to more than we can take at once. Split it and upload each part");
    if (crc32(data) !== crc) skip(`${base} is damaged in the ZIP, so it was not kept`);
    else entries.push({ name, data });
  }
  return entries;
}

// ─── Job lifecycle helpers ───────────────────────────────────────────────────

export async function createImportJob(input: {
  organizationId: number;
  userId: string;
  kind: ImportJob["kind"];
  filename?: string;
  payload: Buffer;
  fieldMap?: Record<string, string>;
}): Promise<ImportJob> {
  // Pre-scan CSV for total rows and reject too-large uploads early.
  let totalRows = 0;
  if (input.kind !== "documents") {
    const csvString = decodeCsvText(input.payload);
    const parsed = parseCSV(csvString);
    if (parsed.length > MAX_IMPORT_ROWS) throw new ImportTooLargeError(parsed.length);
    totalRows = parsed.length;
  }

  const [job] = await db
    .insert(importJobs)
    .values({
      organizationId: input.organizationId,
      userId: input.userId,
      kind: input.kind,
      status: "queued",
      filename: input.filename ?? null,
      fieldMap: input.fieldMap ?? null,
      totalRows,
      processedCount: 0,
      successCount: 0,
      errorCount: 0,
      duplicatesSkipped: 0,
      errors: [],
      // The file travels with the job row, so whichever machine claims the
      // job can read it (DEFECT-0130). It was a path under this machine's /tmp.
      payloadBytes: input.payload,
      payloadRef: "db:import_jobs.payload_bytes",
    })
    .returning();

  return job;
}

export async function createExportJob(input: {
  organizationId: number;
  userId: string;
  params: ExportJob["params"];
}): Promise<ExportJob> {
  const [job] = await db
    .insert(exportJobs)
    .values({
      organizationId: input.organizationId,
      userId: input.userId,
      kind: "everything",
      status: "queued",
      params: input.params,
    })
    .returning();
  return job;
}

/** An import job as the API sees it: never the uploaded bytes. */
export type ImportJobSummary = Omit<ImportJob, "payloadBytes">;
const { payloadBytes: _payloadBytes, ...IMPORT_JOB_SUMMARY_COLUMNS } = getTableColumns(importJobs);

/** `startedBy`: only a job that person started. */
export async function getImportJob(orgId: number, jobId: number, startedBy?: string): Promise<ImportJobSummary | null> {
  const [job] = await db
    .select(IMPORT_JOB_SUMMARY_COLUMNS)
    .from(importJobs)
    .where(and(eq(importJobs.id, jobId), eq(importJobs.organizationId, orgId), startedBy === undefined ? undefined : eq(importJobs.userId, startedBy)))
    .limit(1);
  return job ?? null;
}

export type ExportJobSummary = Omit<ExportJob, "archiveBytes">;
const { archiveBytes: _archiveBytes, ...EXPORT_JOB_SUMMARY_COLUMNS } = getTableColumns(exportJobs);

export async function getExportJob(orgId: number, jobId: number): Promise<ExportJobSummary | null> {
  const [job] = await db
    .select(EXPORT_JOB_SUMMARY_COLUMNS)
    .from(exportJobs)
    .where(and(eq(exportJobs.id, jobId), eq(exportJobs.organizationId, orgId)))
    .limit(1);
  return job ?? null;
}

export async function listImportJobs(orgId: number, limit = 25, startedBy?: string): Promise<ImportJobSummary[]> {
  return db
    .select(IMPORT_JOB_SUMMARY_COLUMNS)
    .from(importJobs)
    .where(and(eq(importJobs.organizationId, orgId), startedBy === undefined ? undefined : eq(importJobs.userId, startedBy)))
    .orderBy(sql`${importJobs.createdAt} DESC`)
    .limit(limit);
}

export async function listExportJobs(orgId: number, limit = 25): Promise<ExportJobSummary[]> {
  return db
    .select(EXPORT_JOB_SUMMARY_COLUMNS)
    .from(exportJobs)
    .where(eq(exportJobs.organizationId, orgId))
    .orderBy(sql`${exportJobs.createdAt} DESC`)
    .limit(limit);
}

// ─── Worker tick ─────────────────────────────────────────────────────────────

/**
 * Pick up the oldest queued import or export job and run it to completion.
 * Returns the count of jobs processed (0 or 1) so the scheduler can report
 * `recordsProcessed`.
 */
/**
 * A `running` import whose worker stopped reporting progress (a crash, deploy
 * or restart mid-run) used to stay "Running" forever with its rows partly
 * inserted. It is failed here with the rows it reached; rows already imported
 * stay. Only the lead importer dedupes a re-upload (by parcel, DEFECT-0140),
 * so the message says so per kind rather than promising it for all.
 */
const STALE_IMPORT_MINUTES = 15;
async function failStaleImportJobs(): Promise<number> {
  const result = await db.execute(sql`
    UPDATE import_jobs
       SET status = 'failed',
           completed_at = now(),
           payload_bytes = NULL,
           error_message = 'Import stopped before finishing: the process running it restarted after '
             || processed_count || ' of ' || total_rows
             || ' rows. Rows already imported are kept. '
             || CASE WHEN kind = 'leads'
                  THEN 'Upload the file again to import the rest; leads already imported are skipped as duplicates.'
                  ELSE 'Uploading the whole file again may import the rows that already made it a second time, so delete those rows before uploading again.'
                END
     WHERE status = 'running'
       AND COALESCE(heartbeat_at, started_at) < now() - (${STALE_IMPORT_MINUTES} * interval '1 minute')
     RETURNING id
  `);
  return ((result as { rows?: unknown[] }).rows ?? []).length;
}

/**
 * Exports have no progress writes, so a `running` export older than an hour
 * lost its worker; fail it rather than show "Running" forever. And an
 * archive past its expiry is dropped from the row (DEFECT-0142) — the
 * download already refuses it.
 */
const STALE_EXPORT_MINUTES = 60;
async function sweepExportJobs(): Promise<void> {
  await db.execute(sql`
    UPDATE export_jobs
       SET status = 'failed', completed_at = now(),
           error_message = 'Export stopped before finishing: the process running it restarted. Request the export again.'
     WHERE status = 'running'
       AND started_at < now() - (${STALE_EXPORT_MINUTES} * interval '1 minute')
  `);
  await db.execute(sql`
    UPDATE export_jobs SET archive_bytes = NULL
     WHERE archive_bytes IS NOT NULL AND expires_at < now()
  `);
}

export async function runMigrationJobsTick(): Promise<number> {
  await failStaleImportJobs().catch((err) =>
    logger.warn("[migrationJobs] stale-import sweep failed", { error: String(err) }),
  );
  await sweepExportJobs().catch((err) =>
    logger.warn("[migrationJobs] export sweep failed", { error: String(err) }),
  );
  const importJob = await claimNextImportJob();
  if (importJob) {
    await runImportJob(importJob);
    return 1;
  }
  const exportJob = await claimNextExportJob();
  if (exportJob) {
    await runExportJob(exportJob);
    return 1;
  }
  return 0;
}

async function claimNextImportJob(): Promise<ImportJob | null> {
  // Atomic claim: SET status=running WHERE status=queued, returning row.
  const result = await db.execute(sql`
    UPDATE import_jobs
       SET status = 'running', started_at = now(), heartbeat_at = now()
     WHERE id = (
       SELECT id FROM import_jobs
        WHERE status = 'queued'
        ORDER BY created_at ASC
        LIMIT 1
        FOR UPDATE SKIP LOCKED
     )
     RETURNING *
  `);
  const row = (result as { rows?: any[] }).rows?.[0];
  if (!row) return null;
  return mapImportJobRow(row);
}

async function claimNextExportJob(): Promise<ExportJob | null> {
  const result = await db.execute(sql`
    UPDATE export_jobs
       SET status = 'running', started_at = now()
     WHERE id = (
       SELECT id FROM export_jobs
        WHERE status = 'queued'
        ORDER BY created_at ASC
        LIMIT 1
        FOR UPDATE SKIP LOCKED
     )
     RETURNING *
  `);
  const row = (result as { rows?: any[] }).rows?.[0];
  if (!row) return null;
  return mapExportJobRow(row);
}

function mapImportJobRow(row: any): ImportJob {
  return {
    id: row.id,
    organizationId: row.organization_id,
    userId: row.user_id,
    kind: row.kind,
    status: row.status,
    filename: row.filename,
    payloadRef: row.payload_ref,
    payloadBytes: row.payload_bytes ?? null,
    heartbeatAt: row.heartbeat_at ?? null,
    fieldMap: row.field_map,
    totalRows: row.total_rows,
    processedCount: row.processed_count,
    successCount: row.success_count,
    errorCount: row.error_count,
    duplicatesSkipped: row.duplicates_skipped,
    errors: row.errors ?? [],
    result: row.result,
    errorMessage: row.error_message,
    verifyStatus: row.verify_status ?? null,
    verifyFindings: row.verify_findings ?? null,
    createdAt: row.created_at,
    startedAt: row.started_at,
    completedAt: row.completed_at,
  };
}

function mapExportJobRow(row: any): ExportJob {
  return {
    id: row.id,
    organizationId: row.organization_id,
    userId: row.user_id,
    kind: row.kind,
    status: row.status,
    params: row.params ?? {},
    archivePath: row.archive_path,
    archiveBytes: row.archive_bytes ?? null,
    archiveSizeBytes: row.archive_size_bytes,
    entityCounts: row.entity_counts,
    errorMessage: row.error_message,
    createdAt: row.created_at,
    startedAt: row.started_at,
    completedAt: row.completed_at,
    expiresAt: row.expires_at,
  };
}

// ─── Import worker ───────────────────────────────────────────────────────────

/** Run one claimed job. Exported so a real-database test can run its own without the shared queue. */
export async function runImportJob(job: ImportJob): Promise<void> {
  try {
    // The upload lives in the row (DEFECT-0130). Legacy rows queued before
    // migration 0252 still name a local file.
    let payload: Buffer;
    if (job.payloadBytes) {
      payload = Buffer.from(job.payloadBytes);
    } else if (job.payloadRef && !job.payloadRef.startsWith("db:")) {
      payload = await fs.readFile(job.payloadRef);
    } else {
      throw new Error("Import job has no uploaded file to read");
    }

    if (job.kind === "documents") {
      const result = await processDocumentImport(job, payload);
      await markImportComplete(job, result);
      return;
    }

    if (job.kind === "communications") {
      const result = await processCommunicationsImport(job, payload);
      await markImportComplete(job, result);
      return;
    }

    // CSV-shaped imports: leads / properties / deals / notes
    const csvData = parseCSV(decodeCsvText(payload));
    const total = csvData.length;
    let success = 0;
    let errorCount = 0;
    let dupes = 0;
    const errorSamples: Array<{ row: number; error: string }> = [];
    const ignoredColumns = new Set<string>();
    const skipReasons: ImportSkipReason[] = [];
    let suppressed = 0;

    // Asked again here because leads may have been added while the job waited.
    // Before the first row, so the file is refused whole.
    const overLimit = await importOverPlanLimit(job.organizationId, job.kind, total);
    if (overLimit) throw new Error(importPlanLimitMessage(overLimit, total));

    // Once for the file: a chunk must not take the loans of the chunk before it for ones already here.
    const knownLoans = job.kind === "notes" ? await loansAlreadyHere(csvData, job.organizationId, job.fieldMap ?? undefined) : undefined;
    for (let offset = 0; offset < total; offset += IMPORT_CHUNK_SIZE) {
      const chunk = csvData.slice(offset, offset + IMPORT_CHUNK_SIZE);
      const chunkResult = await runImportChunk(job, chunk, knownLoans);
      success += chunkResult.successCount;
      errorCount += chunkResult.errorCount;
      dupes += chunkResult.duplicatesSkipped;
      suppressed += chunkResult.suppressedSkipped ?? 0;
      mergeSkipReasons(skipReasons, chunkResult.skipReasons, offset);
      for (const c of chunkResult.ignoredColumns ?? []) ignoredColumns.add(c);
      for (const e of chunkResult.errors) {
        if (errorSamples.length < 100) {
          errorSamples.push({ row: offset + e.row, error: e.error });
        }
      }
      await writeImportProgress(job.id, job.organizationId, {
        processedCount: offset + chunk.length,
        successCount: success,
        errorCount,
        duplicatesSkipped: dupes,
        errors: errorSamples,
      });
    }

    await markImportComplete(job, {
      totalRows: total,
      successCount: success,
      errorCount,
      duplicatesSkipped: dupes,
      errors: errorSamples,
      ignoredColumns: [...ignoredColumns],
      suppressedSkipped: suppressed,
      skipReasons,
    });
  } catch (err) {
    logger.error("[migrationJobs] Import job failed", { jobId: job.id, error: err });
    await unscopedForPlatformOps(IMPORT_QUEUE_REASON)
      .update(importJobs)
      .set({
        status: "failed",
        errorMessage: importRowError(err),
        completedAt: clock.now(),
        payloadBytes: null,
      })
      .where(and(eq(importJobs.id, job.id), eq(importJobs.status, "running")));
  }
}

class ImportNoLongerRunningError extends Error {}

/**
 * Progress + heartbeat, only while the job is still ours (DEFECT-0130 audit).
 * Every progress write refreshes heartbeat_at, so a long document or
 * communications import is not swept as dead. If the row is no longer
 * 'running' — the stale sweep failed it, or it was cancelled — the worker
 * stops instead of writing on, and a swept job can never later flip to
 * completed after the customer was told to upload it again.
 */
async function writeImportProgress(
  jobId: number,
  organizationId: number,
  patch: Partial<Pick<ImportJob, "processedCount" | "successCount" | "errorCount" | "duplicatesSkipped" | "errors" | "totalRows">>,
): Promise<void> {
  const still = await db
    .update(importJobs)
    .set({ ...patch, heartbeatAt: clock.now() })
    .where(and(eq(importJobs.id, jobId), eq(importJobs.organizationId, organizationId), eq(importJobs.status, "running")))
    .returning({ id: importJobs.id });
  if (still.length === 0) throw new ImportNoLongerRunningError(`import job ${jobId} is no longer running`);
}

async function runImportChunk(
  job: ImportJob,
  chunk: Array<Record<string, string>>,
  knownLoans?: LoansAlreadyHere,
): Promise<{
  successCount: number;
  errorCount: number;
  duplicatesSkipped: number;
  errors: Array<{ row: number; error: string }>;
  ignoredColumns?: string[];
  suppressedSkipped?: number;
  skipReasons?: ImportSkipReason[];
}> {
  if (job.kind === "leads") {
    const r = await importLeads(chunk, job.organizationId, {
      fieldMap: job.fieldMap,
      // This runs in the scheduled worker: lead.created must be durable.
      durableEvents: true,
    });
    return {
      successCount: r.successCount,
      errorCount: r.errorCount,
      duplicatesSkipped: r.duplicatesSkipped,
      errors: r.errors.map((e) => ({ row: e.row, error: e.error })),
      ignoredColumns: r.ignoredColumns,
      suppressedSkipped: r.suppressedSkipped,
      skipReasons: r.skipReasons,
    };
  }
  if (job.kind === "properties") {
    const r = await importProperties(chunk, job.organizationId, { durableEvents: true });
    return {
      successCount: r.successCount,
      errorCount: r.errorCount,
      duplicatesSkipped: r.duplicatesSkipped,
      errors: r.errors.map((e) => ({ row: e.row, error: e.error })),
      skipReasons: r.skipReasons,
    };
  }
  if (job.kind === "deals") {
    const r = await importDeals(chunk, job.organizationId, { durableEvents: true });
    return {
      successCount: r.successCount,
      errorCount: r.errorCount,
      duplicatesSkipped: r.duplicatesSkipped,
      errors: r.errors.map((e) => ({ row: e.row, error: e.error })),
    };
  }
  if (job.kind === "notes") {
    const r = await importNotesFromCSV(chunk, job.organizationId, job.fieldMap ?? undefined, knownLoans);
    return {
      successCount: r.successCount,
      errorCount: r.errorCount,
      duplicatesSkipped: r.duplicatesSkipped,
      errors: r.errors.map((e) => ({ row: e.row, error: e.error })),
      skipReasons: r.skipReasons,
    };
  }
  throw new Error(`Unsupported import kind for chunked CSV: ${job.kind}`);
}

async function processCommunicationsImport(
  job: ImportJob,
  payload: Buffer
): Promise<{
  totalRows: number;
  successCount: number;
  errorCount: number;
  duplicatesSkipped: number;
  errors: Array<{ row: number; error: string }>;
  /** Leads whose own uploaded texts told the customer to stop. */
  optedOut: number;
  /** The same, but with no phone number saved that a text can reach, so nothing was marked. The first fifty. */
  stopsWithoutPhone: string[];
  /** How many more there were than the ones named. */
  moreStopsWithoutPhone: number;
}> {
  const rows = parseCSV(decodeCsvText(payload));
  let success = 0;
  let errorCount = 0;
  let duplicates = 0;
  const errorSamples: Array<{ row: number; error: string }> = [];
  const timeZone = await resolveOrgTimeZone(job.organizationId);

  // One lookup per person and per thread, so a 1K-row import doesn't fire 1K of each.
  const leadByEmail = new Map<string, { id: number; phone: string | null; email: string } | null>();
  const threads = new Map<string, { id: number; lastMessageAt: Date | null }>();
  // How many of the same message were here before this file, and how many of them the file has named so far.
  const same = new Map<string, { before: number; seen: number }>();
  const lastWord = new Map<number, LastWord>();

  for (let i = 0; i < rows.length; i += IMPORT_CHUNK_SIZE) {
    const chunk = rows.slice(i, i + IMPORT_CHUNK_SIZE);
    for (let j = 0; j < chunk.length; j++) {
      const rowNumber = i + j + 2; // +2 for 1-based + header row
      try {
        const { email, channel, body, direction, sentAt } = readMessageRow(chunk[j], { timeZone, now: clock.now() });

        let lead = leadByEmail.get(email);
        if (lead === undefined) {
          const [match] = await db
            .select({ id: leads.id, phone: leads.phone })
            .from(leads)
            .where(and(eq(leads.organizationId, job.organizationId), sql`lower(trim(${leads.email})) = ${email}`, isNull(leads.deletedAt)))
            .orderBy(asc(leads.id))
            .limit(1);
          lead = match ? { ...match, email } : null;
          leadByEmail.set(email, lead);
        }
        if (!lead) throw new MessageRowError(`No lead has the email address ${email}`);

        // Find-or-create a conversation per lead+channel.
        const threadKey = `${lead.id}:${channel}`;
        let convo = threads.get(threadKey);
        if (!convo) {
          const mine = { id: conversations.id, lastMessageAt: conversations.lastMessageAt };
          [convo] = await db
            .select(mine)
            .from(conversations)
            .where(and(eq(conversations.organizationId, job.organizationId), eq(conversations.leadId, lead.id), eq(conversations.channel, channel)))
            .orderBy(asc(conversations.id))
            .limit(1);
          if (!convo) {
            [convo] = await db
              .insert(conversations)
              .values({ organizationId: job.organizationId, leadId: lead.id, channel, status: "active" })
              .returning(mine);
          }
          threads.set(threadKey, convo);
        }

        // Asked even of a message already here: an import that stopped half way is finished by uploading it again.
        if (channel === "sms" && direction === "inbound") {
          const said = detectOptKeyword(body);
          const last = lastWord.get(lead.id);
          if ((said === "opt_out" || said === "opt_in") && (!last || last.sentAt <= sentAt)) lastWord.set(lead.id, { phone: lead.phone, email, body, sentAt });
        }

        const key = JSON.stringify([convo.id, direction, sentAt.getTime(), body]);
        let copies = same.get(key);
        if (!copies) {
          const [{ n }] = await db
            .select({ n: sql<number>`count(*)::int` })
            .from(messages)
            .where(and(
              eq(messages.organizationId, job.organizationId),
              eq(messages.conversationId, convo.id),
              gte(messages.createdAt, sentAt),
              // Our own export writes thousandths of a second; the database keeps millionths.
              lt(messages.createdAt, new Date(sentAt.getTime() + 1)),
              eq(messages.direction, direction),
              eq(messages.content, body),
            ));
          copies = { before: n, seen: 0 };
          same.set(key, copies);
        }
        copies.seen++;
        if (copies.seen <= copies.before) {
          duplicates++;
          continue;
        }

        await db.insert(messages).values({
          conversationId: convo.id,
          organizationId: job.organizationId,
          direction,
          sender: direction === "outbound" ? "human" : "lead",
          content: body,
          status: "delivered",
          createdAt: sentAt,
          metadata: { importedFrom: "migration", originalRow: rowNumber },
        });
        if (!convo.lastMessageAt || convo.lastMessageAt < sentAt) {
          await db
            .update(conversations)
            .set({ lastMessageAt: sql`greatest(${conversations.lastMessageAt}, ${sentAt.toISOString()}::timestamp)` })
            .where(and(eq(conversations.id, convo.id), eq(conversations.organizationId, job.organizationId)));
          convo.lastMessageAt = sentAt;
        }

        success++;
      } catch (err) {
        errorCount++;
        if (errorSamples.length < 100) {
          errorSamples.push({
            row: rowNumber,
            error: importRowError(err),
          });
        }
      }
    }

    await writeImportProgress(job.id, job.organizationId, {
      processedCount: Math.min(i + chunk.length, rows.length),
      successCount: success,
      errorCount,
      duplicatesSkipped: duplicates,
      errors: errorSamples,
    });
  }

  return {
    totalRows: rows.length,
    successCount: success,
    errorCount,
    duplicatesSkipped: duplicates,
    errors: errorSamples,
    ...(await honorImportedStops(job.organizationId, lastWord)),
  };
}

interface LastWord {
  phone: string | null;
  email: string;
  body: string;
  sentAt: Date;
}

/**
 * "STOP" in the history is still their STOP. The last time each lead said it,
 * or took it back, in the uploaded texts decides; written permission given to this
 * company since then stands.
 */
async function honorImportedStops(organizationId: number, lastWord: ReadonlyMap<number, LastWord>): Promise<{ optedOut: number; stopsWithoutPhone: string[]; moreStopsWithoutPhone: number }> {
  let optedOut = 0;
  const stopsWithoutPhone: string[] = [];
  for (const [leadId, { phone, email, body, sentAt }] of lastWord) {
    if (detectOptKeyword(body) !== "opt_out") continue;
    const lead = await storage.getLead(organizationId, leadId);
    if (!lead || leadHasOptedOut(lead)) continue;
    if (hasWrittenSmsConsent(lead) && lead.consentDate && lead.consentDate > sentAt) continue;
    if (phone?.replace(/\D/g, "")) await processOptKeyword(organizationId, phone, body, `an imported text of ${sentAt.toISOString().slice(0, 10)}`);
    // A STOP is recorded by number, and "555" matches nobody. Ask whether it took before saying it did.
    const after = await storage.getLead(organizationId, leadId);
    if (after && leadHasOptedOut(after)) optedOut++;
    else stopsWithoutPhone.push(email);
  }
  return { optedOut, stopsWithoutPhone: stopsWithoutPhone.slice(0, 50), moreStopsWithoutPhone: Math.max(0, stopsWithoutPhone.length - 50) };
}

async function processDocumentImport(
  job: ImportJob,
  payload: Buffer
): Promise<{
  totalRows: number;
  successCount: number;
  errorCount: number;
  duplicatesSkipped: number;
  errors: Array<{ row: number; error: string }>;
}> {
  // ZIP signature check ("PK\x03\x04")
  if (payload.length < 4 || payload.readUInt32LE(0) !== 0x04034b50) {
    throw new Error("Documents import expects a ZIP file");
  }
  const entries = readZipArchive(payload);

  let success = 0;
  let errorCount = 0;
  const errorSamples: Array<{ row: number; error: string }> = [];

  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    try {
      const base = path.basename(entry.name);
      if (entry.problem) throw new Error(entry.problem);
      // Filename pattern: lead_{email}.* or property_{apn}.*
      const leadMatch = base.match(/^lead[_-](.+?)\.[^.]+$/i);
      const propMatch = base.match(/^property[_-](.+?)\.[^.]+$/i);
      if ((leadMatch || propMatch) && entry.data.length === 0) throw new Error(`${base} is empty, so there was nothing to keep`);
      if (leadMatch) {
        const email = leadMatch[1].toLowerCase();
        const [lead] = await db
          .select({ id: leads.id })
          .from(leads)
          .where(and(eq(leads.organizationId, job.organizationId), sql`lower(${leads.email}) = ${email}`, isNull(leads.deletedAt)))
          .orderBy(asc(leads.id))
          .limit(1);
        if (!lead) throw new Error(`No lead with email ${email}`);
        // Persist in the org's document store, then record it (DEFECT-0143).
        const ref = await keepImportedDocument(job.organizationId, job.id, i, base, entry.data);
        await db.insert(activityLog).values({
          organizationId: job.organizationId,
          action: DOCUMENT_IMPORTED,
          entityType: "lead",
          entityId: lead.id,
          description: `Imported document: ${base}`,
          metadata: { filename: base, sizeBytes: entry.data.length, ref },
        });
        success++;
      } else if (propMatch) {
        const apn = propMatch[1];
        const [prop, another] = await db
          .select({ id: properties.id })
          .from(properties)
          .where(and(eq(properties.organizationId, job.organizationId), eq(properties.apn, apn), liveProperty()))
          .limit(2);
        if (!prop) throw new Error(`No property with APN ${apn}`);
        // The same number exists in many counties: a deed on the wrong parcel is worse than a refusal.
        if (another) throw new Error(`More than one property has APN ${apn}, so ${base} was not attached. Add it from the property's Documents panel`);
        requireDocumentStorage(base);
        // The same record, storage and timeline line as an upload from the
        // property's Documents panel, which is where it is opened.
        await storeObjectDocument({
          organizationId: job.organizationId,
          kind: "property",
          parent: { dealId: null, propertyId: prop.id, acquiredNoteId: null },
          fileName: base,
          contentType: mimeOf(entry.data),
          bytes: entry.data,
          category: null,
          uploadedBy: job.userId,
          alsoRecord: async (tx, doc) => {
            await tx.insert(activityLog).values({
              organizationId: job.organizationId,
              action: DOCUMENT_IMPORTED,
              entityType: "property",
              entityId: prop.id,
              description: `Imported document: ${base}`,
              metadata: { filename: base, sizeBytes: entry.data.length, ref: doc.storageRef, jobId: job.id, documentId: doc.id },
            });
          },
        });
        success++;
      } else {
        throw new Error(
          `Filename ${base} did not match lead_{email}.* or property_{apn}.* pattern`
        );
      }
    } catch (err) {
      errorCount++;
      if (errorSamples.length < 100) {
        errorSamples.push({
          row: i + 1,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    await writeImportProgress(job.id, job.organizationId, {
      totalRows: entries.length,
      processedCount: i + 1,
      successCount: success,
      errorCount,
      errors: errorSamples,
    });
  }

  return {
    totalRows: entries.length,
    successCount: success,
    errorCount,
    duplicatesSkipped: 0,
    errors: errorSamples,
  };
}

async function markImportComplete(
  job: Pick<ImportJob, "id" | "organizationId" | "kind" | "userId">,
  result: {
    totalRows: number;
    successCount: number;
    errorCount: number;
    duplicatesSkipped: number;
    errors: Array<{ row: number; error: string }>;
    /** Kept in the job's `result`: the file's columns no lead field took. */
    ignoredColumns?: string[];
    suppressedSkipped?: number;
    skipReasons?: ImportSkipReason[];
    optedOut?: number;
    stopsWithoutPhone?: string[];
    moreStopsWithoutPhone?: number;
  }
): Promise<void> {
  const completed = await unscopedForPlatformOps(IMPORT_QUEUE_REASON)
    .update(importJobs)
    .set({
      status: "completed",
      totalRows: result.totalRows,
      processedCount: result.totalRows,
      successCount: result.successCount,
      errorCount: result.errorCount,
      duplicatesSkipped: result.duplicatesSkipped,
      errors: result.errors,
      result: result as any,
      completedAt: clock.now(),
      payloadBytes: null,
    })
    .where(and(eq(importJobs.id, job.id), eq(importJobs.status, "running")))
    .returning({ id: importJobs.id });
  if (completed.length === 0) {
    logger.warn("[migrationJobs] import finished after it stopped being 'running'; outcome not overwritten", { jobId: job.id });
    return;
  }

  // CP2 of Jarvis Phase 1 (Verified Act-and-Confirm) — the IMPORTS workflow
  // is the first verify-gated seam. Fire-and-forget: verification is a
  // READ-ONLY observer in CP2 and must NEVER fail or delay the import
  // (blocking / act-and-confirm binding is CP3). enqueueImportVerification
  // catches everything internally.
  void enqueueImportVerification(job, result);

  if (job.kind === "leads") {
    void tellTeamLeadsImported({
      orgId: job.organizationId,
      jobId: job.id,
      importedBy: job.userId,
      added: result.successCount,
      duplicates: result.duplicatesSkipped,
      errors: result.errorCount,
    });
  }
}

/**
 * Enqueue a read-only `verify` dispatch for a just-completed import job,
 * with criteria derived from the job's own record (row accounting, error
 * rate, org-scoping sanity — see verifyQueue.buildImportVerifyCriteria for
 * the honest limits of each). Exported for tests. Never throws.
 */
export async function enqueueImportVerification(
  job: Pick<ImportJob, "id" | "organizationId" | "kind">,
  result: {
    totalRows: number;
    successCount: number;
    errorCount: number;
    duplicatesSkipped: number;
  }
): Promise<void> {
  try {
    const { enqueueVerifyDispatch, buildImportVerifyCriteria } = await import(
      "./solene/verifyQueue"
    );
    const criteria = buildImportVerifyCriteria({
      jobId: job.id,
      organizationId: job.organizationId,
      kind: job.kind,
      totalRows: result.totalRows,
      successCount: result.successCount,
      errorCount: result.errorCount,
      duplicatesSkipped: result.duplicatesSkipped,
    });
    await enqueueVerifyDispatch({
      targetKind: "import",
      targetId: job.id,
      criteria,
      context:
        `Import job #${job.id} (kind=${job.kind}, organization=${job.organizationId}) ` +
        `just completed reporting totalRows=${result.totalRows}, ` +
        `successCount=${result.successCount}, errorCount=${result.errorCount}, ` +
        `duplicatesSkipped=${result.duplicatesSkipped}.`,
    });
  } catch (err) {
    logger.warn("[migrationJobs] import verification enqueue failed", {
      jobId: job.id,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

// ─── Export worker ───────────────────────────────────────────────────────────

const README_TEMPLATE = `# RangeMeridian Data Export

This archive contains a snapshot of your organization's data. The format is
designed to be portable to other CRMs.

## Files

- \`leads.csv\`            — all leads (sellers + buyers)
- \`properties.csv\`       — properties + parcels
- \`deals.csv\`            — acquisition / disposition deals
- \`communications.csv\`   — texts and imported messages (one row per message); emails are in \`lead-emails.csv\` and \`inbox-messages.csv\`
- \`notes.csv\`            — seller-financed (originated) notes
- \`acquired-notes.csv\`   — acquired notes (paper you bought), in the note-tape column set; re-import it through the note-tape import
- \`payments.csv\`         — note payments (servicing ledger + acquired-note ledger)
${FULL_EXPORT_TABLES.map((t) => `- \`${t.entity}.csv\``.padEnd(26) + ` — ${t.describe}`).join("\n")}
- \`audit-log.csv\`        — audit-event timeline
- \`files-manifest.csv\`   — every file on record, and whether its bytes are in this archive
- \`attachments/\`         — files brought in by a documents import, keyed by entity type + ID
- \`schema.json\`          — export schema version + entity counts

A reply from a lead is in both \`lead-emails.csv\` and \`inbox-messages.csv\`. An
email's HTML version is there only when it has no text version.

A lead you deleted isn't in \`leads.csv\`. Their texts, emails, call notes, offers
and offer letters are still in those files.

If one of the files above would be too large to build, a note named after it is
in its place, and the other files are complete.

Money is in dollars. Not in this archive: tenants' dates of birth, ID digits and
screening records; the bytes of files listed as "no" in \`files-manifest.csv\`
(open those on their record); and settings, templates and connected accounts.

Only the files listed above are in this archive. What the app holds and this
archive leaves out includes your conversations with Pax, the copy of a campaign
or sequence email that went to each person (the campaign's own wording is in
\`campaigns.csv\`), call transcripts, postal mail history, rehab budgets, buyers
and due diligence checklists.

## Bringing it back into RangeMeridian

\`leads.csv\`, \`properties.csv\` and \`deals.csv\` can be imported again from
Settings > Import / Export, and \`acquired-notes.csv\` through the note-tape
import. The rental, tax certificate, custom field, campaign, task, email, lead
activity and offer files are a record to keep or to load elsewhere;
RangeMeridian has no import for them.

## Importing into another CRM

1. Most CRMs accept the \`leads.csv\` shape directly. Map columns by header.
2. \`communications.csv\` can be replayed via your destination CRM's
   communications-history import flow. Use \`leadEmail\` to match leads.
3. \`attachments/\` is laid out as \`/attachments/{entityType}/{entityId}/{filename}\`.
   Walk the directory and re-upload via your CRM's attachment API.

Generated: {timestamp}
Organization ID: {orgId}
Schema version: 1
`;

/** Build one claimed export. Exported for the same reason as runImportJob. */
export async function runExportJob(job: ExportJob): Promise<void> {
  try {
    const params = job.params ?? {};
    const includeAttachments = params.includeAttachments ?? true;
    const requestedTypes = new Set(
      params.entityTypes ?? FULL_EXPORT_ENTITY_TYPES
    );

    const orgId = job.organizationId;
    const counts: Record<string, number> = {};
    const archiveEntries: ZipEntry[] = [];

    if (requestedTypes.has("leads")) {
      const csv = await exportLeadsToCSV(orgId);
      archiveEntries.push({ name: "leads.csv", data: Buffer.from(csv, "utf8") });
      counts.leads = csv.split("\n").length - 1;
    }
    if (requestedTypes.has("properties")) {
      const csv = await exportPropertiesToCSV(orgId);
      archiveEntries.push({ name: "properties.csv", data: Buffer.from(csv, "utf8") });
      counts.properties = csv.split("\n").length - 1;
    }
    if (requestedTypes.has("deals")) {
      const csv = await exportDealsToCSV(orgId);
      archiveEntries.push({ name: "deals.csv", data: Buffer.from(csv, "utf8") });
      counts.deals = csv.split("\n").length - 1;
    }
    if (requestedTypes.has("notes")) {
      const csv = await exportNotesToCSV(orgId);
      archiveEntries.push({ name: "notes.csv", data: Buffer.from(csv, "utf8") });
      counts.notes = csv.split("\n").length - 1;
    }
    if (requestedTypes.has("acquired-notes")) {
      const csv = await exportAcquiredNotesToCSV(orgId);
      archiveEntries.push({ name: "acquired-notes.csv", data: Buffer.from(csv, "utf8") });
      counts.acquiredNotes = csv.split("\n").length - 1;
    }
    if (requestedTypes.has("communications")) {
      const csv = await buildCommunicationsCsv(orgId);
      archiveEntries.push({ name: "communications.csv", data: Buffer.from(csv, "utf8") });
      counts.communications = csv.split("\n").length - 1;
    }
    if (requestedTypes.has("payments")) {
      const csv = await buildPaymentsCsv(orgId);
      archiveEntries.push({ name: "payments.csv", data: Buffer.from(csv, "utf8") });
      counts.payments = csv.split("\n").length - 1;
    }
    const tables = await packFullExportTables(orgId, requestedTypes);
    archiveEntries.push(...tables.files);
    Object.assign(counts, tables.counts);
    if (requestedTypes.has("audit-log")) {
      const csv = await buildAuditLogCsv(orgId);
      archiveEntries.push({ name: "audit-log.csv", data: Buffer.from(csv, "utf8") });
      counts.auditLog = csv.split("\n").length - 1;
    }

    if (includeAttachments) {
      // Walk activity_log for document_imported entries and re-pack them.
      const docRows = await db
        .select()
        .from(activityLog)
        .where(liveImportedDocuments(orgId));
      let attachmentCount = 0;
      let attachmentsMissing = 0;
      for (const row of docRows) {
        const meta = importedDocumentMeta(row);
        if (!meta.ref && !meta.path) continue;
        try {
          // Stored documents come back from the org's own namespace; legacy
          // /tmp paths are read if still present (they usually are not) —
          // and only from the directory the old importer wrote to, never an
          // arbitrary path a row happens to name.
          const data = meta.ref ? await getOrgObject(orgId, meta.ref) : await readLegacyImportFile(meta.path!);
          const safeName = (meta.filename ?? "file").replace(/[^A-Za-z0-9._-]/g, "_");
          archiveEntries.push({
            name: `attachments/${row.entityType}/${row.entityId}/${safeName}`,
            data,
          });
          attachmentCount++;
        } catch {
          // The bytes are gone (a legacy /tmp path from before storage, or a
          // deleted object). Count it: the export says what it could NOT
          // include instead of under-reporting silently (DEFECT-0143).
          attachmentsMissing++;
        }
      }
      counts.attachments = attachmentCount;
      counts.attachmentsMissing = attachmentsMissing;
    }

    // The files manifest: every file the org has on record — those packed
    // above, those whose bytes are gone, and the stored documents and photos
    // the archive references but does not carry — so the export says what
    // exists, not only what fit.
    if (requestedTypes.has("files-manifest")) {
      const manifest = await buildFilesManifestCsv(orgId, archiveEntries.filter((e) => e.name.startsWith("attachments/")).map((e) => e.name));
      archiveEntries.push({ name: "files-manifest.csv", data: Buffer.from(manifest, "utf8") });
      counts.filesManifest = manifest.split("\n").length - 1;
    }

    const schemaJson = {
      schemaVersion: 1,
      organizationId: orgId,
      generatedAt: clock.now().toISOString(),
      counts,
      // Files too large to build: a note with the file's name is in its place.
      notIncluded: tables.tooLarge,
      params,
    };
    archiveEntries.push({
      name: "schema.json",
      data: Buffer.from(JSON.stringify(schemaJson, null, 2), "utf8"),
    });
    archiveEntries.push({
      name: "README.md",
      data: Buffer.from(
        README_TEMPLATE.replace("{timestamp}", clock.now().toISOString()).replace(
          "{orgId}",
          String(orgId)
        ),
        "utf8"
      ),
    });

    const zipBuf = await buildZipArchive(archiveEntries);
    // In the row, not this machine's /tmp (DEFECT-0142): the download is
    // served by whichever machine takes the request.
    const archivePath = "db:export_jobs.archive_bytes";

    const expiresAt = new Date(clock.nowMs() + 7 * 24 * 60 * 60 * 1000);

    await db
      .update(exportJobs)
      .set({
        status: "completed",
        archivePath,
        archiveBytes: zipBuf,
        archiveSizeBytes: zipBuf.length,
        entityCounts: counts,
        completedAt: clock.now(),
        expiresAt,
      })
      .where(and(eq(exportJobs.id, job.id), eq(exportJobs.status, "running")));
  } catch (err) {
    logger.error("[migrationJobs] Export job failed", { jobId: job.id, error: err });
    await db
      .update(exportJobs)
      .set({
        status: "failed",
        errorMessage: importRowError(err),
        completedAt: clock.now(),
      })
      .where(eq(exportJobs.id, job.id));
  }
}

async function buildCommunicationsCsv(orgId: number): Promise<string> {
  const rows = await db
    .select({
      messageId: messages.id,
      conversationId: messages.conversationId,
      leadId: conversations.leadId,
      leadEmail: leads.email,
      channel: conversations.channel,
      direction: messages.direction,
      sender: messages.sender,
      content: messages.content,
      status: messages.status,
      createdAt: messages.createdAt,
    })
    .from(messages)
    .innerJoin(conversations, eq(messages.conversationId, conversations.id))
    .leftJoin(leads, eq(conversations.leadId, leads.id))
    .where(eq(messages.organizationId, orgId))
    .orderBy(asc(messages.createdAt));

  // `leadEmail` is the column POST /api/import/communications matches leads on
  // (processCommunicationsImport). The export carried only the source
  // organization's lead id, so the archive's own README sent people to a column
  // the file did not have (G11 sweep).
  const headers = [
    "messageId",
    "conversationId",
    "leadId",
    "leadEmail",
    "channel",
    "direction",
    "sender",
    "content",
    "status",
    "createdAt",
  ];
  const lines = [headers.join(",")];
  for (const r of rows) {
    lines.push(
      [
        r.messageId,
        r.conversationId,
        r.leadId,
        csvEscape(r.leadEmail ?? ""),
        r.channel,
        r.direction,
        r.sender,
        csvEscape(r.content),
        r.status,
        r.createdAt?.toISOString() ?? "",
      ].join(",")
    );
  }
  return lines.join("\n");
}

async function buildAuditLogCsv(orgId: number): Promise<string> {
  const rows = await db
    .select()
    .from(activityLog)
    .where(eq(activityLog.organizationId, orgId))
    .orderBy(asc(activityLog.id));
  const headers = ["id", "userId", "action", "entityType", "entityId", "description", "createdAt"];
  const lines = [headers.join(",")];
  for (const r of rows) {
    lines.push(
      [
        r.id,
        r.userId ?? "",
        r.action,
        r.entityType,
        r.entityId,
        csvEscape(r.description ?? ""),
        r.createdAt?.toISOString() ?? "",
      ].join(",")
    );
  }
  return lines.join("\n");
}

/** Every entity the one-click full export carries by default. */
export const FULL_EXPORT_ENTITY_TYPES = ["leads", "properties", "deals", "communications", "notes", "acquired-notes", "payments", ...FULL_EXPORT_TABLES.map((t) => t.entity), "audit-log", "files-manifest"];

/** Note payments: the servicing ledger (payments) and the acquired-note ledger (note_payments). */
export async function buildPaymentsCsv(orgId: number): Promise<string> {
  const headers = ["ledger", "id", "noteId", "paymentDate", "dueDate", "amount", "principal", "interest", "fees", "statusOrType", "method", "createdAt"];
  const lines = [headers.join(",")];
  const servicing = await db.select().from(payments).where(eq(payments.organizationId, orgId)).orderBy(asc(payments.id));
  for (const r of servicing) {
    lines.push(["servicing", r.id, r.noteId, r.paymentDate?.toISOString() ?? "", r.dueDate?.toISOString() ?? "", r.amount, r.principalAmount, r.interestAmount, Number(r.feeAmount ?? 0) + Number(r.lateFeeAmount ?? 0), r.status, csvEscape(r.paymentMethod ?? ""), r.createdAt?.toISOString() ?? ""].join(","));
  }
  const acquired = await db.select().from(notePayments).where(eq(notePayments.organizationId, orgId)).orderBy(asc(notePayments.paymentDate));
  for (const r of acquired) {
    const cents = (n: unknown) => (Number(n ?? 0) / 100).toFixed(2);
    lines.push(["acquired_note", r.id, r.noteId, String(r.paymentDate ?? ""), "", cents(Number(r.principalCents ?? 0) + Number(r.interestCents ?? 0) + Number(r.escrowCents ?? 0) + Number(r.lateFeeCents ?? 0)), cents(r.principalCents), cents(r.interestCents), cents(r.lateFeeCents), csvEscape(String(r.paymentType ?? "")), csvEscape(String(r.paymentMethod ?? "")), r.createdAt ? new Date(r.createdAt).toISOString() : ""].join(","));
  }
  return lines.join("\n");
}

export async function buildFilesManifestCsv(orgId: number, packed: string[]): Promise<string> {
  const lines = ["source,entityType,entityId,name,reference,inArchive"];
  const packedSet = new Set(packed);
  const imported = await db.select().from(activityLog).where(liveImportedDocuments(orgId));
  const listed = new Set<string>();
  for (const row of imported) {
    const meta = importedDocumentMeta(row);
    if (!meta.ref && !meta.path) continue;
    if (meta.documentId) listed.add(meta.documentId);
    const safeName = (meta.filename ?? "file").replace(/[^A-Za-z0-9._-]/g, "_");
    const name = `attachments/${row.entityType}/${row.entityId}/${safeName}`;
    lines.push(["imported_document", row.entityType, row.entityId, csvEscape(meta.filename ?? ""), csvEscape(meta.ref ?? meta.path ?? ""), packedSet.has(name) ? "yes" : "no (bytes missing)"].join(","));
  }
  // Files uploaded on a deal, property or note. An imported property file is one too, and is listed above.
  const uploaded = await db.select().from(uploadedDocuments).where(eq(uploadedDocuments.organizationId, orgId)).orderBy(asc(uploadedDocuments.createdAt));
  for (const r of uploaded) {
    if (listed.has(r.id)) continue;
    const [type, id] = r.dealId ? ["deal", r.dealId] : r.propertyId ? ["property", r.propertyId] : ["acquired_note", r.acquiredNoteId];
    lines.push(["uploaded_document", type, id, csvEscape(r.fileName ?? ""), csvEscape(r.storageRef ?? ""), "no (referenced)"].join(","));
  }
  const analyzed = await db.select({ id: documentAnalysis.id, fileUrl: documentAnalysis.fileUrl }).from(documentAnalysis).where(eq(documentAnalysis.organizationId, orgId)).orderBy(asc(documentAnalysis.id));
  for (const r of analyzed) if (r.fileUrl) lines.push(["analyzed_document", "document_analysis", r.id, "", csvEscape(r.fileUrl), "no (referenced)"].join(","));
  // property_photos has no organization column: scoped through the property.
  const photos = await db
    .select({ id: propertyPhotos.id, propertyId: propertyPhotos.propertyId, filename: propertyPhotos.filename, storageKey: propertyPhotos.storageKey })
    .from(propertyPhotos)
    .innerJoin(properties, eq(properties.id, propertyPhotos.propertyId))
    .where(eq(properties.organizationId, orgId))
    .orderBy(asc(propertyPhotos.id));
  for (const r of photos) lines.push(["property_photo", "property", r.propertyId, csvEscape(r.filename ?? ""), csvEscape(r.storageKey), "no (referenced)"].join(","));
  return lines.join("\n");
}

function csvEscape(v: string): string {
  if (v == null) return "";
  if (/[",\n\r]/.test(v)) {
    return '"' + v.replace(/"/g, '""') + '"';
  }
  return v;
}

export async function readExportArchive(jobId: number, orgId: number): Promise<Buffer | null> {
  const [job] = await db
    .select({ archiveBytes: exportJobs.archiveBytes, archivePath: exportJobs.archivePath, expiresAt: exportJobs.expiresAt })
    .from(exportJobs)
    .where(and(eq(exportJobs.id, jobId), eq(exportJobs.organizationId, orgId)))
    .limit(1);
  if (!job) return null;
  if (job.expiresAt && job.expiresAt.getTime() < clock.nowMs()) return null;
  if (job.archiveBytes) return Buffer.from(job.archiveBytes);
  // Legacy rows built before migration 0253 name a local file.
  if (!job.archivePath || job.archivePath.startsWith("db:")) return null;
  try {
    return await fs.readFile(job.archivePath);
  } catch {
    return null;
  }
}

// Suppress unused-import lint on `teamMembers` — referenced by future
// assignedTo email→userId resolution work in importLeads.
void teamMembers;
