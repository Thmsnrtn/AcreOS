/**
 * T5 — Automated Database Backup Job
 *
 * Runs a pg_dump and uploads it to S3. A backup counts only once it is off
 * this machine: the container's disk is gone at the next deploy, so a dump
 * that was written here and not shipped is not a backup. Every path that does
 * not end in an S3 object ends in `success: false` and a founder page.
 * Scheduled via BullMQ cron when REDIS_URL is set.
 *
 * Required env vars for S3 uploads:
 *   AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY, AWS_REGION
 *   DB_BACKUP_S3_BUCKET (e.g. "acreos-db-backups")
 *
 * Retention: keeps last 30 days of backups (older objects deleted via S3
 * lifecycle rule — configure that in the AWS console on the bucket).
 *
 * Usage: imported by server/index.ts at startup to register the cron job.
 */

import { execFile } from "child_process";
import { promisify } from "util";
import path from "path";
import fs from "fs";
import os from "os";
import { log } from "../utils/log";
import { pgEnvFromDatabaseUrl } from "../utils/pgEnv";
import { pgMajorFromVersionNum, resolvePgClientTool } from "../utils/pgClientTools";
import { clock } from "../utils/clock";
import {
  BACKUP_MANIFEST_FORMAT,
  BACKUP_MANIFEST_SUFFIX,
  CROWN_JEWEL_TABLES,
  type BackupManifest,
} from "./backupManifest";

const execFileAsync = promisify(execFile);

export interface BackupResult {
  success: boolean;
  filename?: string;
  sizeBytes?: number;
  destination?: string;
  error?: string;
  timestamp: string;
}

/** The connected server's major version, asked of the server itself. */
async function connectedServerMajor(): Promise<number> {
  const { db } = await import("../db");
  const { sql } = await import("drizzle-orm");
  const res = await db.execute(sql`show server_version_num`);
  const rows = (res as unknown as { rows: Array<Record<string, unknown>> }).rows;
  return pgMajorFromVersionNum(String(rows[0]?.server_version_num ?? ""));
}

/**
 * Dump the database AND record what the dump holds, in one snapshot.
 *
 * A REPEATABLE READ transaction exports its snapshot; the crown-jewel counts
 * are read inside it, and pg_dump runs with `--snapshot` so it dumps exactly
 * that state while the transaction is held open. Rows written meanwhile are in
 * neither the counts nor the dump — so a restore must reproduce the counts
 * exactly (backupManifest.ts). `afterSnapshot` exists for the real-database
 * test that writes rows between the two; production never passes it.
 */
export async function dumpWithManifest(
  outputPath: string,
  hooks: { afterSnapshot?: () => Promise<void> } = {},
): Promise<BackupManifest> {
  const dbUrl = process.env.DATABASE_URL;
  if (!dbUrl) throw new Error("DATABASE_URL not set");
  // The pg_dump of the SERVER's major version, or a refusal that names the
  // package to install — never whichever pg_dump PATH holds (pgClientTools.ts).
  const serverMajor = await connectedServerMajor();
  const pgDump = await resolvePgClientTool("pg_dump", serverMajor);

  const { Client } = await import("pg");
  const client = new Client({ connectionString: dbUrl });
  await client.connect();
  try {
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    const snapshot = String((await client.query("SELECT pg_export_snapshot() AS s")).rows[0].s);
    const takenAt = clock.now().toISOString();
    const counts: Record<string, number | null> = {};
    for (const table of CROWN_JEWEL_TABLES) {
      const present = (await client.query("SELECT to_regclass($1) IS NOT NULL AS present", [`public."${table}"`])).rows[0].present === true;
      counts[table] = present ? Number((await client.query(`SELECT count(*)::bigint AS c FROM "${table}"`)).rows[0].c) : null;
    }
    await hooks.afterSnapshot?.();
    // execFile (no shell) + credentials via PG* env — never on the argv,
    // which any local process could read with `ps`.
    await execFileAsync(
      pgDump,
      ["--no-owner", "--no-acl", `--snapshot=${snapshot}`, "-f", outputPath],
      {
        env: { ...process.env, ...pgEnvFromDatabaseUrl(dbUrl) },
        maxBuffer: 16 * 1024 * 1024,
        timeout: 30 * 60 * 1000,
      },
    );
    await client.query("COMMIT");
    return { format: BACKUP_MANIFEST_FORMAT, takenAt, serverMajor, counts };
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    await client.end().catch(() => undefined);
  }
}

/** S3's single-PUT object size limit (5 GiB). Module-private; dbBackupShipsOrFails.test.ts pins the number independently. */
const S3_SINGLE_PUT_MAX_BYTES = 5 * 1024 * 1024 * 1024;

/**
 * Ship the dump off this machine. Returns the S3 location, or THROWS — a
 * missing bucket and a failed upload are both "there is no backup", and the
 * caller turns a throw into `success: false` and a page. (This used to return
 * `local:<path>` on either, after which the caller deleted that file and
 * reported success.)
 */
async function uploadToS3(filePath: string, key: string): Promise<string> {
  const bucket = process.env.DB_BACKUP_S3_BUCKET;
  const region = process.env.AWS_REGION || "us-east-1";

  if (!bucket) {
    throw new Error("DB_BACKUP_S3_BUCKET is not set — there is nowhere off this machine to put the backup");
  }

  // STREAMED from disk, never read whole. The staging dump is already ~497 MB
  // (K3 record, 2026-12-08); a whole-file read held all of it in memory on a
  // 2 GB worker and was not viable at all on the ~1 GB web machine. A single
  // PUT takes a stream when ContentLength is known, up to S3's 5 GiB cap —
  // past that the upload must go multipart, so refuse by name rather than
  // let S3 answer with a generic error.
  //
  // The descriptor is opened SYNCHRONOUSLY and the length read from it, so
  // the length and the bytes are the same file, and the stream never opens
  // lazily after the caller's cleanup has removed the dump (an async open
  // that lost that race emitted an unhandled ENOENT).
  const fd = fs.openSync(filePath, "r");
  let body: fs.ReadStream | null = null;
  try {
    const sizeBytes = fs.fstatSync(fd).size;
    if (sizeBytes > S3_SINGLE_PUT_MAX_BYTES) {
      throw new Error(
        `upload to s3://${bucket}/${key} refused: ${sizeBytes} bytes exceeds the single-PUT limit (${S3_SINGLE_PUT_MAX_BYTES}); the backup upload must move to multipart`,
      );
    }
    const { S3Client, PutObjectCommand } = await import("@aws-sdk/client-s3");
    const client = new S3Client({ region });
    body = fs.createReadStream(filePath, { fd, autoClose: true });
    try {
      await client.send(
        new PutObjectCommand({
          Bucket: bucket,
          Key: key,
          Body: body,
          ContentLength: sizeBytes,
          ContentType: "application/octet-stream",
          ServerSideEncryption: "AES256",
        }),
      );
    } catch (err) {
      throw new Error(`upload to s3://${bucket}/${key} failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  } finally {
    // destroy() closes the descriptor the stream owns; with no stream yet,
    // close it here.
    if (body) body.destroy();
    else fs.closeSync(fd);
  }
  return `s3://${bucket}/${key}`;
}

/** The two steps a backup is made of; tests replace them, production never does. */
export interface BackupSteps {
  /** Writes the dump to outputPath and returns what it holds (backupManifest.ts). */
  dump: (outputPath: string) => Promise<BackupManifest>;
  upload: (filePath: string, key: string) => Promise<string>;
}

export async function runDbBackup(steps: Partial<BackupSteps> = {}): Promise<BackupResult> {
  const dump = steps.dump ?? ((p: string) => dumpWithManifest(p));
  const upload = steps.upload ?? uploadToS3;
  const timestamp = clock.now().toISOString().replace(/[:.]/g, "-");
  const filename = `acreos-backup-${timestamp}.sql`;
  // A private directory (mode 0700, unpredictable name), not a guessable path
  // in the shared temp dir: the dump holds every customer row, and another
  // local user must neither read it nor plant a file or link at its name.
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "acreos-backup-"));
  const outputPath = path.join(workDir, filename);
  const manifestPath = outputPath + BACKUP_MANIFEST_SUFFIX;
  const removeWorkDir = () => {
    try { fs.rmSync(workDir, { recursive: true, force: true }); } catch {}
  };
  const s3Key = `database-backups/${clock.now().getFullYear()}/${filename}`;

  log(`Starting database backup → ${filename}`, "dbBackup");

  try {
    const manifest = await dump(outputPath);
    if (!manifest || manifest.format !== BACKUP_MANIFEST_FORMAT) {
      throw new Error("the dump step returned no manifest — a backup the restore proof cannot hold to its own counts");
    }
    const stats = fs.statSync(outputPath);
    if (stats.size === 0) throw new Error("pg_dump wrote an empty file");
    // The manifest goes up FIRST. The restore proof picks the newest dump; a
    // dump whose manifest failed to land would be held only to live counts.
    // A manifest whose dump failed to land is an orphan nothing reads.
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), { flag: "wx", mode: 0o600 });
    await upload(manifestPath, s3Key + BACKUP_MANIFEST_SUFFIX);
    const destination = await upload(outputPath, s3Key);

    removeWorkDir();

    const result: BackupResult = {
      success: true,
      filename,
      sizeBytes: stats.size,
      destination,
      timestamp: clock.now().toISOString(),
    };

    log(`Backup complete: ${(stats.size / 1024 / 1024).toFixed(2)}MB → ${destination}`, "dbBackup");
    return result;
  } catch (err: any) {
    removeWorkDir();

    log(`Backup failed: ${err.message}`, "dbBackup");
    // Audit F-13-1: a failing daily backup must page the founder's phone, not
    // sit in the Class-C in-app tray the generic job:failed event resolves to.
    try {
      const { raiseAlert } = await import("../services/alertSpine");
      await raiseAlert({
        severity: "critical",
        source: "dbBackup",
        title: "Daily DB backup FAILED",
        detail: `The daily database backup job failed: ${err.message}`,
        dedupeKey: "db_backup_failed",
        domain: "reliability",
        citedReason: "A backup that does not run is data-loss exposure for customer records.",
      });
    } catch (pageErr) {
      log(`DB backup failure page also failed: ${pageErr}`, "dbBackup");
    }
    return {
      success: false,
      error: err.message,
      timestamp: clock.now().toISOString(),
    };
  }
}


/**
 * Worker-substrate entrypoint (no BullMQ / Redis required).
 *
 * The Postgres-job-lock scheduler in server/jobs/runScheduledJobs.ts calls
 * this directly under withJobLock. Config-gated: a backup is only durable if
 * it can be shipped off-box, so without an S3 destination (DB_BACKUP_S3_BUCKET)
 * the job is wired but dormant — it logs a structured INFO and no-ops cleanly
 * rather than writing a dump to ephemeral container /tmp that vanishes on the
 * next deploy. Once the bucket + AWS creds land, the job activates with no
 * further code change.
 */
export async function runDbBackupIfConfigured(): Promise<void> {
  if (!process.env.DB_BACKUP_S3_BUCKET) {
    log(
      "skipped — backup destination (DB_BACKUP_S3_BUCKET) not configured; job wired but dormant until creds land",
      "dbBackup",
    );
    return;
  }
  const result = await runDbBackup();
  if (!result.success) {
    log(`Scheduled DB backup failed: ${result.error}`, "dbBackup");
  }
}
