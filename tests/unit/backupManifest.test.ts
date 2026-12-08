/**
 * A restore is held to the counts its own dump's snapshot held — exactly
 * (data audit D-6(d), #1099). The old proof compared with LIVE production
 * within 20%, so a backup missing a sixth of the leads passed.
 */
import { describe, expect, it } from "vitest";
import {
  BACKUP_MANIFEST_FORMAT,
  CROWN_JEWEL_TABLES,
  compareRestoreToManifest,
  parseBackupManifest,
  type BackupManifest,
} from "../../server/jobs/backupManifest";
import { CROWN_JEWEL_TABLES as VERIFIER_TABLES } from "../../server/jobs/backupRestoreVerify";

const manifest = (counts: Record<string, number | null>): BackupManifest => ({
  format: BACKUP_MANIFEST_FORMAT,
  takenAt: "2026-12-06T03:00:00.000Z",
  serverMajor: 16,
  counts,
});
const full = { organizations: 3, leads: 1000, properties: 400, deals: 50, financial_ledger: null };
const restoredOf = (counts: Record<string, number | null>) =>
  CROWN_JEWEL_TABLES.map((table) => ({ table, restored: table in counts ? counts[table] : null }));

describe("compareRestoreToManifest — exact, per crown-jewel table", () => {
  it("one list: the verifier counts exactly the tables the backup records", () => {
    expect(VERIFIER_TABLES).toBe(CROWN_JEWEL_TABLES);
  });

  it("an exact restore passes", () => {
    const r = compareRestoreToManifest(manifest(full), restoredOf(full));
    expect(r.ok).toBe(true);
    expect(r.tables).toHaveLength(CROWN_JEWEL_TABLES.length);
  });

  it("ONE missing lead fails — what the live-tolerance proof waved through at up to 20%", () => {
    const r = compareRestoreToManifest(manifest(full), restoredOf({ ...full, leads: 999 }));
    expect(r.ok).toBe(false);
    expect(r.tables.find((t) => t.table === "leads")).toMatchObject({ ok: false, expected: 1000, restored: 999 });
  });

  it("an extra row fails too: a restore that invents rows is not the backup", () => {
    expect(compareRestoreToManifest(manifest(full), restoredOf({ ...full, deals: 51 })).ok).toBe(false);
  });

  it("a table the snapshot held that the restore lacks fails", () => {
    const r = compareRestoreToManifest(manifest(full), restoredOf({ ...full, properties: null }));
    expect(r.tables.find((t) => t.table === "properties")).toMatchObject({ ok: false, note: "missing from the restore" });
  });

  it("a table absent in both is fine; absent in the snapshot but present after restore is not", () => {
    expect(compareRestoreToManifest(manifest(full), restoredOf(full)).tables.find((t) => t.table === "financial_ledger")?.ok).toBe(true);
    expect(compareRestoreToManifest(manifest(full), restoredOf({ ...full, financial_ledger: 0 })).ok).toBe(false);
  });

  it("a manifest that does not list a crown-jewel table cannot vouch for it", () => {
    const { deals: _omit, ...withoutDeals } = full;
    const r = compareRestoreToManifest(manifest(withoutDeals), restoredOf(full));
    expect(r.tables.find((t) => t.table === "deals")).toMatchObject({ ok: false });
  });
});

describe("parseBackupManifest — a manifest that cannot be trusted is refused, not defaulted", () => {
  it("round-trips a manifest", () => {
    expect(parseBackupManifest(JSON.stringify(manifest(full)))).toEqual(manifest(full));
  });
  it("refuses an unknown format and a manifest without counts", () => {
    expect(() => parseBackupManifest(JSON.stringify({ ...manifest(full), format: "other/1" }))).toThrow(/unknown backup manifest format/);
    expect(() => parseBackupManifest(JSON.stringify({ format: BACKUP_MANIFEST_FORMAT }))).toThrow(/no counts/);
    expect(() => parseBackupManifest("not json")).toThrow();
  });
});
