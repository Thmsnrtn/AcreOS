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

async function runPgDump(outputPath: string): Promise<void> {
  const dbUrl = process.env.DATABASE_URL;
  if (!dbUrl) throw new Error("DATABASE_URL not set");
  // The pg_dump of the SERVER's major version, or a refusal that names the
  // package to install — never whichever pg_dump PATH holds (pgClientTools.ts).
  const pgDump = await resolvePgClientTool("pg_dump", await connectedServerMajor());
  // execFile (no shell) + credentials via PG* env — never on the argv,
  // which any local process could read with `ps`.
  await execFileAsync(
    pgDump,
    ["--no-owner", "--no-acl", "-f", outputPath],
    {
      env: { ...process.env, ...pgEnvFromDatabaseUrl(dbUrl) },
      maxBuffer: 16 * 1024 * 1024,
      timeout: 30 * 60 * 1000,
    },
  );
}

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

  const { S3Client, PutObjectCommand } = await import("@aws-sdk/client-s3");
  const client = new S3Client({ region });
  const fileContent = fs.readFileSync(filePath);
  try {
    await client.send(
      new PutObjectCommand({
        Bucket: bucket,
        Key: key,
        Body: fileContent,
        ContentType: "application/octet-stream",
        ServerSideEncryption: "AES256",
      })
    );
  } catch (err) {
    throw new Error(`upload to s3://${bucket}/${key} failed: ${err instanceof Error ? err.message : String(err)}`);
  }
  return `s3://${bucket}/${key}`;
}

/** The two steps a backup is made of; tests replace them, production never does. */
export interface BackupSteps {
  dump: (outputPath: string) => Promise<void>;
  upload: (filePath: string, key: string) => Promise<string>;
}

export async function runDbBackup(steps: Partial<BackupSteps> = {}): Promise<BackupResult> {
  const dump = steps.dump ?? runPgDump;
  const upload = steps.upload ?? uploadToS3;
  const timestamp = clock.now().toISOString().replace(/[:.]/g, "-");
  const filename = `acreos-backup-${timestamp}.sql`;
  const outputPath = path.join(os.tmpdir(), filename);
  const s3Key = `database-backups/${clock.now().getFullYear()}/${filename}`;

  log(`Starting database backup → ${filename}`, "dbBackup");

  try {
    await dump(outputPath);
    const stats = fs.statSync(outputPath);
    if (stats.size === 0) throw new Error("pg_dump wrote an empty file");
    const destination = await upload(outputPath, s3Key);

    // Cleanup local temp file
    try { fs.unlinkSync(outputPath); } catch {}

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
    // Cleanup temp file on failure
    try { if (fs.existsSync(outputPath)) fs.unlinkSync(outputPath); } catch {}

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
 * Register the daily backup cron job with BullMQ.
 * Call this from server startup after the job queue is initialized.
 */
export async function registerBackupCronJob(): Promise<void> {
  const redisUrl = process.env.REDIS_URL;
  if (!redisUrl) {
    log("REDIS_URL not set — daily DB backup cron skipped (set REDIS_URL to enable)", "dbBackup");
    return;
  }

  try {
    const { Queue } = await import("bullmq");
    const IORedis = (await import("ioredis")).default;

    const connection = new IORedis(redisUrl, { maxRetriesPerRequest: null });
    const queue = new Queue("acreos-system-jobs", { connection });

    // Remove any existing backup job (idempotent)
    await queue.remove("daily-db-backup").catch(() => {});

    // Schedule daily at 3:00 AM UTC
    await queue.add(
      "db-backup",
      { type: "db-backup" },
      {
        jobId: "daily-db-backup",
        repeat: { pattern: "0 3 * * *" },
        removeOnComplete: { count: 7 },
        removeOnFail: { count: 3 },
      }
    );

    log("Daily DB backup cron registered (3:00 AM UTC)", "dbBackup");
  } catch (err: any) {
    log(`Failed to register backup cron: ${err.message}`, "dbBackup");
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
