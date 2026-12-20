/**
 * Launch readiness: "is there a backup we have actually restored?"
 *
 * `backup_verified` is the weekly restore proof's ledger
 * (server/jobs/backupRestoreVerify.ts): one row per run, saying whether the
 * newest S3 dump restored into a scratch database with crown-jewel row counts
 * intact. Its schema comment promised founder surfaces could read it to answer
 * "when did a restore last actually work?". Until this module, nothing read it.
 * The launch checklist said nothing about backups at all.
 *
 * One item, five honest states:
 *   - backups not configured (the job registry's own predicate)  → incomplete
 *   - configured, but no restore proof has run yet                → incomplete
 *   - the latest proof FAILED                                      → incomplete
 *   - the latest proof passed, but is older than the weekly cadence
 *     allows (the proof has stopped running)                        → incomplete
 *   - the latest proof passed within the window                    → complete
 *
 * Rows written with status "skipped_config" are not proofs and are ignored.
 */
import { desc, inArray } from "drizzle-orm";
import { backupVerified } from "@shared/schema";
import { db } from "../db";
import { backupConfigMissingReason } from "../jobs/jobRegistry";
import { clock } from "../utils/clock";

/** The proof runs weekly (Sun ~05:00 UTC); a day of grace before it counts as stopped. */
const BACKUP_PROOF_MAX_AGE_DAYS = 8;

export interface BackupProofRow {
  status: string;
  verifiedAt: Date;
  error: string | null;
  maxDriftPct: number | null;
}

export interface LaunchReadinessItem {
  key: string;
  label: string;
  description: string;
  priority: "critical" | "core" | "launch" | "growth";
  status: "complete" | "incomplete" | "blocked";
  section: string;
  helpText?: string;
}

const DAY_MS = 24 * 60 * 60 * 1000;
const day = (d: Date) => d.toISOString().slice(0, 10);

const BASE = {
  key: "backups_restore_proven",
  label: "Backups restore (proven weekly)",
  priority: "critical" as const,
  section: "section-config",
};

function backupReadinessItem(
  configMissing: string | null,
  latest: BackupProofRow | null,
  now: Date,
): LaunchReadinessItem {
  if (configMissing) {
    return {
      ...BASE,
      status: "incomplete",
      description: "No off-machine backups: the daily backup and the weekly restore proof do nothing until a bucket and credentials exist.",
      helpText: configMissing,
    };
  }
  if (!latest) {
    return {
      ...BASE,
      status: "incomplete",
      description: "Backups are configured, but no restore has been proven yet.",
      helpText: "The restore proof runs weekly (Sundays ~05:00 UTC) against the newest backup. This item completes after its first successful run.",
    };
  }
  if (latest.status !== "verified") {
    return {
      ...BASE,
      status: "incomplete",
      description: `The last restore proof FAILED on ${day(latest.verifiedAt)}.`,
      helpText: latest.error
        ? `It reported: ${latest.error}`
        : "It recorded no error text. Check the worker logs for backupRestoreVerify.",
    };
  }
  const ageDays = Math.floor((now.getTime() - latest.verifiedAt.getTime()) / DAY_MS);
  if (ageDays > BACKUP_PROOF_MAX_AGE_DAYS) {
    return {
      ...BASE,
      status: "incomplete",
      description: `The last proven restore is ${ageDays} days old (${day(latest.verifiedAt)}). The weekly proof has stopped running.`,
      helpText: "Check that the worker is running and that backupRestoreVerify is not config-dormant (the deadman lists dormant jobs).",
    };
  }
  const drift = latest.maxDriftPct == null ? "" : `, largest row-count drift ${latest.maxDriftPct.toFixed(2)}%`;
  return {
    ...BASE,
    status: "complete",
    description: `A backup restored successfully on ${day(latest.verifiedAt)}${drift}.`,
  };
}

/** The item as the launch-readiness route serves it: real config, the newest real proof. */
async function loadBackupReadinessItem(now: Date = clock.now()): Promise<LaunchReadinessItem> {
  const [latest] = await db
    .select({
      status: backupVerified.status,
      verifiedAt: backupVerified.verifiedAt,
      error: backupVerified.error,
      maxDriftPct: backupVerified.maxDriftPct,
    })
    .from(backupVerified)
    .where(inArray(backupVerified.status, ["verified", "failed"]))
    .orderBy(desc(backupVerified.verifiedAt), desc(backupVerified.id))
    .limit(1);
  return backupReadinessItem(backupConfigMissingReason(), latest ?? null, now);
}

/**
 * One namespace: the route calls `load`; tests drive `item` (the pure decision)
 * and read `maxAgeDays` rather than restating the window.
 */
export const backupReadiness = {
  load: loadBackupReadinessItem,
  item: backupReadinessItem,
  maxAgeDays: BACKUP_PROOF_MAX_AGE_DAYS,
};
