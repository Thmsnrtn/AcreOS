/**
 * backupManifest.ts — what a backup says it holds, and how a restore is held
 * to it. Dependency-free on purpose: the backup job (dbBackup.ts) and the
 * weekly restore proof (backupRestoreVerify.ts) both import it, and neither
 * may pull the other's imports in.
 *
 * Data audit D-6(d) (#1099): the restore proof compared a restored dump with
 * LIVE production, within 20% — so a backup missing a sixth of the leads
 * passed. The backup now records exact row counts read in the dump's OWN
 * snapshot (pg_export_snapshot + pg_dump --snapshot), and a restore of it
 * must reproduce them exactly.
 */

/**
 * Crown-jewel tables: the data whose loss is unrecoverable-business-ending.
 * `financial_ledger` lives in migrate.mjs DDL only (system-of-record, Tahoe
 * L6); tables absent from the database are recorded as absent (null), not
 * failed, so this list can lead the schema slightly.
 */
export const CROWN_JEWEL_TABLES = [
  "organizations",
  "leads",
  "properties",
  "deals",
  "financial_ledger",
] as const;

export const BACKUP_MANIFEST_FORMAT = "acreos-backup-manifest/1";

/** The manifest object sits beside its dump: `<dump key>.manifest.json`. */
export const BACKUP_MANIFEST_SUFFIX = ".manifest.json";

export interface BackupManifest {
  format: typeof BACKUP_MANIFEST_FORMAT;
  /** When the snapshot was taken (the counts and the dump are both as of it). */
  takenAt: string;
  serverMajor: number;
  /** Exact row counts in the dump's snapshot; null = the table does not exist. */
  counts: Record<string, number | null>;
}

export interface ManifestTableCheck {
  table: string;
  /** Rows the dump's snapshot held (null = table absent there). */
  expected: number | null;
  /** Rows the restore produced (null = table absent after restore). */
  restored: number | null;
  ok: boolean;
  note?: string;
}

/** A manifest read back from storage, or the reason it cannot be trusted. */
export function parseBackupManifest(text: string): BackupManifest {
  const m = JSON.parse(text) as Partial<BackupManifest>;
  if (m.format !== BACKUP_MANIFEST_FORMAT) throw new Error(`unknown backup manifest format '${String(m.format)}'`);
  if (!m.counts || typeof m.counts !== "object") throw new Error("backup manifest has no counts");
  return m as BackupManifest;
}

/**
 * Pure: a restore against the counts its dump's snapshot held. Exact — the
 * dump and the counts were read in one snapshot, so any difference is a dump
 * or a restore that lost or invented rows. Every crown-jewel table must be in
 * the manifest; a missing entry is a manifest that cannot vouch for it.
 */
export function compareRestoreToManifest(
  manifest: BackupManifest,
  restored: Array<{ table: string; restored: number | null }>,
): { ok: boolean; tables: ManifestTableCheck[] } {
  const byTable = new Map(restored.map((r) => [r.table, r.restored]));
  const tables: ManifestTableCheck[] = [];
  for (const table of CROWN_JEWEL_TABLES) {
    const got = byTable.has(table) ? (byTable.get(table) as number | null) : null;
    if (!(table in manifest.counts)) {
      tables.push({ table, expected: null, restored: got, ok: false, note: "the backup manifest does not list this table" });
      continue;
    }
    const expected = manifest.counts[table];
    if (expected === null) {
      tables.push({ table, expected, restored: got, ok: got === null, note: got === null ? "absent when the backup was taken" : "absent in the backup's snapshot but present after restore" });
    } else if (got === null) {
      tables.push({ table, expected, restored: got, ok: false, note: "missing from the restore" });
    } else if (got !== expected) {
      tables.push({ table, expected, restored: got, ok: false, note: `restored ${got} rows; the backup's snapshot held ${expected}` });
    } else {
      tables.push({ table, expected, restored: got, ok: true });
    }
  }
  return { ok: tables.every((t) => t.ok), tables };
}
